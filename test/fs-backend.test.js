import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createTrashFileSystem, harnessRequire, permanentlyDeleteFile, protectedProvider, runtimeVersion } from '../src/fs-backend.js';
import { wrappedBashTool } from '../src/index.js';
import { inspectTarget } from '../src/target.js';

const installed = { skip: process.env.DSH_INSTALL_DIR || process.resourcesPath ? false : 'DSH installation is not available' };
const fullAccess = 'danger-full-access';
const bundle = new URL('../', import.meta.url);

async function runtime() {
  const require = harnessRequire();
  const resolve = spec => pathToFileURL(require.resolve(spec)).href;
  const load = id => import(resolve(`@deepseek-ai/${id}`));
  const [{ Context }, { SandboxedFileSystem }, { FsError }] = await Promise.all([
    load('cordis'), load('dsh-fs-sandbox'), load('dsh-fs'),
  ]);
  return { Context, SandboxedFileSystem, FsError, require, resolve, load };
}

async function workspace(t) {
  const parent = await mkdtemp(join(await realpath(tmpdir()), 'rm2trash-backend-'));
  // Only clean up the exact, freshly allocated test directory.
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'workspace');
  const bin = join(parent, 'mock-recycle-bin');
  await Promise.all([mkdir(root), mkdir(bin)]);
  return { parent, root, bin };
}

function mountPolicy(ctx, workspaceRoot, mode = fullAccess) {
  const policy = { mode, workspaceRoot };
  ctx.provide('sandboxPolicy', { defaultMode: mode, resolve: () => policy });
  return policy;
}

async function fixture(t, { supported = () => true, mode, onPrepare, recycle, inspect } = {}) {
  const { Context, SandboxedFileSystem, FsError } = await runtime();
  const { parent, root, bin } = await workspace(t);
  const calls = [];
  const ctx = new Context();
  const policy = mountPolicy(ctx, root, mode);
  const Provider = createTrashFileSystem(SandboxedFileSystem, FsError, {
    supported, inspect,
    async prepare(absolute) {
      calls.push(['prepare', absolute]);
      await onPrepare?.(absolute);
      return async () => {
        calls.push(['recycle', absolute]);
        const destination = join(bin, basename(absolute));
        if (recycle) return recycle(absolute, destination);
        await rename(absolute, destination);
        return { stdout: 'RECYCLED\n', stderr: '' };
      };
    },
  });
  const fiber = ctx.plugin(Provider, { cwd: root });
  t.after(() => fiber.dispose());
  await fiber.await();
  const fs = ctx.get('fs');
  assert.ok(fs instanceof Provider);
  assert.ok(fs instanceof SandboxedFileSystem);
  assert.ok(fiber.ctx.get('fs') instanceof Provider); // Different contexts expose different service proxies.
  assert.equal(fs[protectedProvider], true);
  return { fs, FsError, calls, policy, parent, root, bin };
}

function fsError(FsError, code, message) {
  return error => error instanceof FsError && error.code === code && (!message || message.test(error.message));
}

async function absent(path) {
  await assert.rejects(readFile(path), { code: 'ENOENT' });
}

test('mounted rc.5 provider recycles a version-checked deletion and returns the original basis', installed, async t => {
  const { fs, calls, root, bin } = await fixture(t);
  const name = '草稿 [1].txt';
  const path = join(root, name);
  await writeFile(path, 'original\n');
  const target = await fs.resolve(name);
  const { version } = await fs.stat(target);
  assert.deepEqual(await fs.deleteFile(target, { version }), { before: 'original\n' });
  assert.deepEqual(calls, [['prepare', path], ['recycle', path]]);
  await absent(path);
  assert.equal(await readFile(join(bin, name), 'utf8'), 'original\n');
});

test('a stale version is rejected before the recycler is prepared', installed, async t => {
  const { fs, FsError, calls, root } = await fixture(t);
  const path = join(root, 'stale.txt');
  await writeFile(path, 'observed');
  const target = await fs.resolve(path);
  const { version } = await fs.stat(target);
  await writeFile(path, 'changed since observing');
  await assert.rejects(fs.deleteFile(target, { version }), fsError(FsError, 'FS_STALE_VERSION'));
  assert.deepEqual(calls, []);
  assert.equal(await readFile(path, 'utf8'), 'changed since observing');
});

test('standing and explicit restricted policies deny delete and move without file effects', installed, async t => {
  const { fs, FsError, calls, policy, root } = await fixture(t, { mode: 'workspace-write' });
  const sourcePath = join(root, 'source.txt');
  const destinationPath = join(root, 'dest.txt');
  await writeFile(sourcePath, 'source');
  const source = await fs.resolve(sourcePath);
  const destination = await fs.resolve(destinationPath);
  assert.equal(fs.sandboxMode, policy.mode);
  await assert.rejects(fs.deleteFile(source), fsError(FsError, 'FS_SANDBOX_DENIED'));
  const restricted = { ...policy, mode: 'read-only' };
  await assert.rejects(fs.deleteFile(source, undefined, undefined, restricted), fsError(FsError, 'FS_SANDBOX_DENIED'));
  await assert.rejects(fs.moveFile(source, destination, {}, undefined, restricted), fsError(FsError, 'FS_SANDBOX_DENIED'));
  assert.deepEqual(calls, []);
  assert.equal(await readFile(sourcePath, 'utf8'), 'source');
  await absent(destinationPath);
});

test('unsupported and out-of-workspace deletions fail closed', installed, async t => {
  const { fs, FsError, calls, parent, root } = await fixture(t, { supported: () => false });
  const file = join(root, 'preserved.txt');
  await writeFile(file, 'keep');
  await assert.rejects(fs.deleteFile(await fs.resolve(file)), fsError(FsError, 'FS_IO_ERROR', /not supported/));
  assert.deepEqual(calls, []);
  assert.equal(await readFile(file, 'utf8'), 'keep');

  const supported = await fixture(t);
  const outside = join(parent, 'outside.txt');
  await writeFile(outside, 'outside');
  await assert.rejects(supported.fs.deleteFile(await supported.fs.resolve(outside)), {
    code: 'FS_IO_ERROR', message: /inside the original session directory/,
  });
  assert.deepEqual(supported.calls, []);
  assert.equal(await readFile(outside, 'utf8'), 'outside');
});

test('revalidation after recycler preparation prevents recycling a changed file', installed, async t => {
  const { fs, FsError, calls, root, bin } = await fixture(t, {
    onPrepare: absolute => writeFile(absolute, 'different content during preparation'),
  });
  const path = join(root, 'changed.txt');
  await writeFile(path, 'original');
  await assert.rejects(fs.deleteFile(await fs.resolve(path)), fsError(FsError, 'FS_IO_ERROR', /changed before recycling/));
  assert.deepEqual(calls, [['prepare', path]]);
  assert.equal(await readFile(path, 'utf8'), 'different content during preparation');
  await absent(join(bin, 'changed.txt'));
});

test('move publishes the destination, then recycles its source once with rc.5 outcomes', installed, async t => {
  const { fs, calls, root, bin } = await fixture(t, {
    async recycle(absolute, binPath) {
      assert.equal(await readFile(join(root, 'dest.txt'), 'utf8'), 'source\n');
      await rename(absolute, binPath);
      return { stdout: 'RECYCLED\n', stderr: '' };
    },
  });
  const sourcePath = join(root, 'source.txt');
  const destinationPath = join(root, 'dest.txt');
  await writeFile(sourcePath, 'source\n');
  await writeFile(destinationPath, 'previous destination');
  const source = await fs.resolve(sourcePath);
  const destination = await fs.resolve(destinationPath);
  const expectedSource = { version: (await fs.stat(source)).version };
  const expectedDestination = { kind: 'replaceIfVersion', version: (await fs.stat(destination)).version };
  const out = await fs.moveFile(source, destination, { expectedSource, expectedDestination });
  assert.deepEqual(out, { sourceDeleted: true, sourceBefore: 'source\n', destination: {
    operation: 'update', version: (await fs.stat(destination)).version, before: 'previous destination', after: 'source\n',
  } });
  assert.deepEqual(calls, [['prepare', sourcePath], ['recycle', sourcePath]]);
  await absent(sourcePath);
  assert.equal(await readFile(join(bin, 'source.txt'), 'utf8'), 'source\n');
});

test('recycler failure is typed, with no fallback or retry and a partial move outcome', installed, async t => {
  const { fs, FsError, calls, root, bin } = await fixture(t, {
    recycle: async () => { throw new Error('mock recycle rejected'); },
  });
  const sourcePath = join(root, 'source.txt');
  const destinationPath = join(root, 'dest.txt');
  await writeFile(sourcePath, 'source');
  const source = await fs.resolve(sourcePath);
  await assert.rejects(fs.deleteFile(source), fsError(FsError, 'FS_IO_ERROR', /could not confirm system trash/i));
  assert.deepEqual(calls, [['prepare', sourcePath], ['recycle', sourcePath]]);
  assert.equal(await readFile(sourcePath, 'utf8'), 'source');
  calls.length = 0;
  const destination = await fs.resolve(destinationPath);
  const out = await fs.moveFile(source, destination, {});
  assert.equal(out.sourceDeleted, false);
  assert.equal(out.sourceBefore, 'source');
  assert.equal(out.sourceFailure.code, 'FS_IO_ERROR');
  assert.match(out.sourceFailure.message, /could not confirm system trash/i);
  assert.deepEqual(out.destination, {
    operation: 'create', version: (await fs.stat(destination)).version, before: null, after: 'source',
  });
  assert.deepEqual(calls, [['prepare', sourcePath], ['recycle', sourcePath]]);
  assert.equal(await readFile(sourcePath, 'utf8'), 'source');
  assert.equal(await readFile(destinationPath, 'utf8'), 'source');
  await absent(join(bin, 'source.txt'));
});

const irreversible = { skip: installed.skip || (process.getuid?.() === 0 ? 'permanent deletion is disabled as root' : false) };

test('explicit rm unlinks only preflighted files; force and flag-like filenames still recycle', irreversible, async t => {
  const { fs, policy, calls, root, bin } = await fixture(t);
  const session = { header: { cwd: root } };
  const ctx = { get: key => ({ fs, sandboxPolicy: { resolve: () => policy } })[key] };
  const bash = wrappedBashTool(ctx);
  const invoke = (command, signal = new AbortController().signal) => bash.execute({ command }, { agent: { session }, signal });
  const a = join(root, 'draft one.txt');
  const b = join(root, 'draft-two.txt');
  const flag = join(root, '--permanent');
  const ordinary = join(root, 'ordinary.txt');
  const dir = join(root, 'directory');
  await Promise.all([a, b, flag, ordinary].map(path => writeFile(path, 'fixture')));
  await mkdir(dir);
  const alias = join(root, 'hard-link');
  await link(b, alias);
  if (process.platform !== 'win32') await symlink(b, join(root, 'symbolic-link'));
  for (const operand of ['missing', 'directory', 'hard-link', '../out', ...(process.platform === 'win32' ? [] : ['symbolic-link'])]) {
    await assert.rejects(invoke(`rm --permanent -- "draft one.txt" ${operand}`));
    assert.equal(await readFile(a, 'utf8'), 'fixture');
  }
  const cancelled = new AbortController();
  cancelled.abort();
  await assert.rejects(invoke('rm --permanent -- "draft one.txt"', cancelled.signal));
  policy.mode = 'read-only';
  await assert.rejects(invoke('rm --permanent -- "draft one.txt"'), /requires full access/);
  policy.mode = fullAccess;
  assert.deepEqual(calls, []);

  // Replace the multiply linked fixture with a single-link file of its own.
  await rename(b, join(root, 'original-draft-two.txt'));
  await writeFile(b, 'new fixture', { flag: 'wx' });
  assert.deepEqual(await invoke('rm --permanent -- "draft one.txt" draft-two.txt draft-two.txt'), { permanentlyDeleted: [a, b] });
  await Promise.all([a, b, join(bin, basename(a)), join(bin, basename(b))].map(absent));
  assert.deepEqual(calls, []);
  assert.deepEqual(await invoke('rm -rf -- ordinary.txt --permanent missing'), {
    trashed: [ordinary, flag], missing: [join(root, 'missing')],
  });
  assert.equal(await readFile(join(bin, '--permanent'), 'utf8'), 'fixture');
  assert.equal(await readFile(alias, 'utf8'), 'fixture');
});

test('permanent batch stops on a late failure and reports only completed removals', irreversible, async t => {
  let later;
  const { fs, policy, calls, root, bin } = await fixture(t, {
    inspect(root, path) {
      if (path === later) throw new Error('fixture commit refused');
      return inspectTarget(root, path);
    },
  });
  const session = { header: { cwd: root } };
  const ctx = { get: key => ({ fs, sandboxPolicy: { resolve: () => policy } })[key] };
  const first = join(root, 'first.txt');
  later = join(root, 'later.txt');
  const last = join(root, 'last.txt');
  await Promise.all([first, later, last].map(path => writeFile(path, 'fixture')));
  await assert.rejects(wrappedBashTool(ctx).execute({ command: 'rm --permanent -- first.txt later.txt last.txt' },
    { agent: { session }, signal: new AbortController().signal }),
  error => error.message.includes('fixture commit refused') && error.message.includes(`Already permanently deleted: ${JSON.stringify([first])}.`));
  await Promise.all([first, join(bin, basename(first))].map(absent));
  assert.deepEqual(await Promise.all([later, last].map(path => readFile(path, 'utf8'))), ['fixture', 'fixture']);
  assert.deepEqual(calls, []);
});

test('explicit provider refuses stale versions and stale identities at the locked removal seam', irreversible, async t => {
  const { fs, FsError, policy, calls, root } = await fixture(t);
  const path = join(root, 'changed.txt');
  await writeFile(path, 'before');
  const initial = await inspectTarget(root, path);
  const target = await fs.resolve(path);
  const staleVersion = (await fs.stat(target)).version;
  await writeFile(path, 'updated contents');
  await assert.rejects(fs[permanentlyDeleteFile](target, { version: staleVersion }, initial, undefined, policy),
    fsError(FsError, 'FS_STALE_VERSION'));
  const { version } = await fs.stat(target);
  await assert.rejects(fs[permanentlyDeleteFile](target, { version }, initial, undefined, policy),
    fsError(FsError, 'FS_IO_ERROR', /changed before permanent deletion/));
  assert.deepEqual(calls, []);
  assert.equal(await readFile(path, 'utf8'), 'updated contents');
});

test('standalone patch mounts the replacement filesystem and isolated tool names in an rc.5 EntryTree', installed, async t => {
  const { Context, SandboxedFileSystem, FsError, require, resolve, load } = await runtime();
  const [boot, { default: Loader, EntryTree }, { entryListSchema }, { auditRows }] = await Promise.all([
    load('dsh-app-boot'), load('cordis-plugin-loader'), load('cordis-plugin-include'), load('dsh-agent-preset-registry'),
  ]);
  const yaml = createRequire(resolve('@deepseek-ai/dsh-app-boot'))('js-yaml');
  const manifest = JSON.parse(await readFile(new URL('package.json', bundle), 'utf8'));
  assert.equal(boot.getDshRuntimeVersion(), runtimeVersion);
  assert.equal(boot.evaluatePluginCompatibility(manifest), undefined);
  const basePath = require.resolve('@deepseek-ai/dsh-base/package.json');
  const baseText = await readFile(join(dirname(basePath), require(basePath).dsh.bundle.patch), 'utf8');
  const base = yaml.load(baseText, { schema: entryListSchema });
  const baseFs = base.flatMap(patch => patch.insert ?? []).find(row => row.name === '@deepseek-ai/dsh-fs-sandbox');
  assert.ok(baseFs);
  const patch = yaml.load(await readFile(new URL(manifest.dsh.bundle.patch, bundle), 'utf8'));
  const warnings = [];
  const rows = boot.composeEntries([[{ insert: [baseFs] }], patch], message => warnings.push(message));
  assert.deepEqual(warnings, []);
  const stock = rows.find(row => row.id === baseFs.id);
  const replacement = rows.find(row => row.name === `${manifest.name}/fs-backend`);
  assert.equal(stock.disabled, true);
  assert.equal(replacement.disabled ?? false, false);
  const replacementModule = new URL(manifest.exports['./fs-backend'], bundle).href;
  const { root } = await workspace(t);
  const toolModule = new URL(manifest.exports['.'], bundle).href;
  const path = join(root, 'unmodified.txt');
  await writeFile(path, 'fixture');
  const ctx = new Context();
  ctx.baseUrl = resolve('@deepseek-ai/dsh/package.json');
  mountPolicy(ctx, root, 'read-only'); // Do not invoke a native recycler in this test.
  const prompt = ctx.plugin((await load('dsh-system-prompt')).default);
  await prompt.await();
  t.after(() => prompt.dispose());
  const { default: ToolsService, validateJsonSchemaValue } = await load('dsh-tools');
  const toolRegistry = ctx.plugin(ToolsService);
  await toolRegistry.await();
  t.after(() => toolRegistry.dispose());
  const loader = ctx.plugin(Loader);
  try {
    await loader.await();
    const owner = ctx.plugin({ inject: ['loader'], apply() {} });
    await owner.await();
    const tree = new EntryTree(owner.ctx);
    try {
      await tree.root.update(rows.map(row => ({ ...row,
        name: row === replacement ? replacementModule : row.name === manifest.name ? toolModule : resolve(row.name),
      })));
      await tree.await();
      assert.deepEqual(await auditRows(tree), { failed: [], pending: [] });
      assert.equal([...tree.entries()].length, rows.length);
      const fs = ctx.get('fs');
      const tools = ctx.get('tools');
      const adapter = tools.get('rm2trash_rm');
      assert.equal(adapter?.name, 'rm2trash_rm');
      assert.equal(tools.get('rm2trash_file')?.name, 'rm2trash_file');
      validateJsonSchemaValue(adapter.output.schema, { trashed: [path], missing: [] });
      validateJsonSchemaValue(adapter.output.schema, { permanentlyDeleted: [path] });
      assert.equal(tools.get('bash'), undefined);
      assert.ok(fs instanceof SandboxedFileSystem);
      assert.equal(fs[protectedProvider], true);
      assert.equal(fs.sandboxMode, 'read-only');
      assert.equal(await fs.readText(await fs.resolve(path)), 'fixture');
      await assert.rejects(fs.deleteFile(await fs.resolve(path)), fsError(FsError, 'FS_SANDBOX_DENIED'));
    } finally {
      await tree.root.stop();
      await owner.dispose();
    }
    assert.equal(ctx.get('fs'), undefined);
  } finally {
    await loader.dispose();
  }
});
