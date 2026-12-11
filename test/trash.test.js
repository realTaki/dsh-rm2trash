import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdtemp, readFile, realpath, writeFile, mkdir, rmdir, symlink, link, unlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { apply, inject, guardFor, trashTool } from '../src/index.js';
import { inspectTarget, targetPath } from '../src/target.js';
import { prepareTrash, performTrash, supportsTrash } from '../src/native.js';

const root = process.platform === 'win32' ? 'C:\\Matter' : '/Matter';
const absolute = path.join(root, '草稿 `[1]`.txt');
const success = { stdout: 'RECYCLED\n', stderr: '' };

function harness({ reply, identities = ['original', 'original'], mode = 'danger-full-access',
  provider = true, native = async () => success, supported = () => true } = {}) {
  const controller = new AbortController();
  const agent = { session: { header: { cwd: root } } };
  let asks = 0, calls = 0, inspected = 0;
  const tool = trashTool({ get(service) {
    if (service === 'sandboxPolicy') return { resolve: () => ({ workspaceRoot: root, mode }) };
    if (service === 'userQuestions' && provider) return { async ask(request) {
      ++asks;
      assert.equal(request.agent, agent);
      const [q] = request.questions;
      assert.ok(q.detail.includes(absolute));
      assert.equal(q.intent.approve, 'Move to system trash');
      const answer = { id: q.id, selected: [q.intent.approve] };
      return reply ? reply(answer, controller) : { answers: [answer] };
    } };
  } }, {
    supported,
    inspect: async (dir, candidate) => {
      assert.equal(dir, root);
      assert.equal(path.resolve(dir, candidate), absolute);
      return { absolute, identity: identities[inspected++] };
    },
    prepare: async name => {
      assert.equal(name, absolute);
      return async () => { ++calls; return native(); };
    },
  });
  return { execute: args => tool.execute({ path: path.basename(absolute), ...args }, { agent, signal: controller.signal }),
    counts: () => [asks, inspected, calls] };
}

test('exact positive human selection commits once after revalidation', async () => {
  const h = harness();
  assert.deepEqual(await h.execute(), { status: 'trashed', path: absolute });
  assert.deepEqual(h.counts(), [1, 2, 1]);
});

test('refusal, skip, custom text, mismatched answer, and model flag cannot authorize trash', async () => {
  for (const adapt of [
    a => ({ ...a, selected: ['Keep file'] }), a => ({ ...a, selected: [] }),
    a => ({ ...a, custom: 'Move to system trash' }), a => ({ ...a, id: 'previous-question' }),
    a => ({ ...a, selected: [...a.selected, 'Keep file'] }),
  ]) {
    const h = harness({ reply: a => ({ answers: [adapt(a)] }) });
    assert.equal((await h.execute({ confirmed: true })).status, 'not_confirmed');
    assert.deepEqual(h.counts(), [1, 1, 0]);
  }
});

test('disconnected, cancelled, stale identity, read-only, and unsupported calls do not move', async () => {
  const matrix = [
    [{ reply: () => { throw new Error('no answerer'); } }, /No confirmation received/],
    [{ reply: (a, controller) => { controller.abort(); return { answers: [a] }; } }, null],
    [{ identities: ['original', 'replacement'] }, /changed during confirmation/],
    [{ mode: 'read-only' }, /read-only/],
    [{ mode: 'workspace-write' }, /workspace-write/],
    [{ provider: false }, /User confirmation is unavailable/],
    [{ supported: () => false }, /No supported system trash/],
  ];
  for (const [options, expected] of matrix) {
    const h = harness(options);
    if (expected) await assert.rejects(h.execute(), expected);
    else assert.equal((await h.execute()).status, 'not_confirmed');
    assert.equal(h.counts()[2], 0);
  }
});

test('native failure or malformed receipt fails without retry or fallback', async () => {
  for (const native of [async () => { throw new Error('denied'); }, async () => ({}),
    async () => ({ ...success, stdout: 'RECYCLED\n\n' }), async () => ({ ...success, stderr: 'unexpected' })]) {
    const h = harness({ native });
    await assert.rejects(h.execute(), /Could not confirm system trash/);
    assert.deepEqual(h.counts(), [1, 2, 1]);
  }
});

test('single literal file only; rejects escape and Windows aliases/streams/UNC', () => {
  assert.equal(targetPath('/Matter', 'dir/草稿 [1].txt', 'darwin').absolute, '/Matter/dir/草稿 [1].txt');
  for (const candidate of ['../outside', './x', '/Matter-sibling/file', '/Matter', 'a/*', 'a\u202eb',
    'path\ncontinued', 'a//b', 'a/', 'a/.Trash/file', '/Matter/sub/../ok']) {
    assert.throws(() => targetPath('/Matter', candidate, 'darwin'));
  }
  for (const candidate of ['D:\\out.txt', '\\rooted.txt', 'C:drive-relative.txt', '\\\\server\\share\\x',
    '\\\\?\\C:\\Matter\\x', 'data.txt:stream', 'CON.txt', 'trailing. ', '$Recycle.Bin\\x']) {
    assert.throws(() => targetPath('C:\\Matter', candidate, 'win32'));
  }
  assert.equal(targetPath('C:\\Matter', 'sub\\草稿.txt', 'win32').absolute, 'C:\\Matter\\sub\\草稿.txt');
});

test('physical inspection refuses directories, hard links, and symlinked paths', async t => {
  const dir = await mkdtemp(path.join(await realpath(tmpdir()), 'dsh-rm2trash-unit-'));
  const file = path.join(dir, 'file.txt');
  const folder = path.join(dir, 'folder');
  const hard = path.join(dir, 'hard.txt');
  const alias = path.join(dir, 'alias');
  t.after(async () => {
    await unlink(file);
    await unlink(hard);
    if (process.platform !== 'win32') await unlink(alias);
    await rmdir(folder);
    await rmdir(dir);
  });
  await writeFile(file, 'fixture', { flag: 'wx' });
  await mkdir(folder);
  assert.equal((await inspectTarget(dir, 'file.txt')).absolute, file);
  await assert.rejects(inspectTarget(dir, 'folder'));
  await link(file, hard);
  await assert.rejects(inspectTarget(dir, 'file.txt'));
  if (process.platform !== 'win32') {
    await symlink(folder, alias);
    await assert.rejects(inspectTarget(dir, 'alias/anything'));
  }
});

test('allowlist denies arbitrary tools, including same-name global tools', () => {
  const global = new Map([['read', {}], ['present', {}]]);
  const scoped = new Map([['read', {}], ['trash_file', {}]]);
  const agent = {};
  const guard = guardFor({ get: (name, requester, toolSet) => {
    if (toolSet && !toolSet.has(name)) return;
    return (requester && scoped.get(name)) || global.get(name);
  } });
  for (const name of ['bash', 'pwsh', 'terminal_send', 'apply_patch', 'delete_file', 'move_file', 'run_code',
    'subagent', 'workflow', 'plugin_manager', 'mcp__unreviewed__delete', 'present']) {
    assert.match(guard({ name, agent }), /does not allow this tool/);
  }
  for (const name of ['read', 'trash_file']) assert.equal(guard({ name, agent }), undefined);
  assert.match(guard({ name: 'read', agent, toolSet: new Set() }), /does not allow this tool/);
  scoped.delete('read');
  assert.match(guard({ name: 'read', agent }), /does not allow this tool/);
});

test('installed DSH applies the inherited preset guard and keeps it out of other scopes', {
  skip: !process.env.DSH_INSTALL_DIR,
}, async () => {
  const require = createRequire(path.join(process.env.DSH_INSTALL_DIR, 'package.json'));
  const load = id => import(pathToFileURL(require.resolve(`@deepseek-ai/${id}`)).href);
  const { Context } = await load('cordis');
  const { ToolsService } = await load('dsh-tools');
  const { ToolExecutionPipeline } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-tools/pipeline')).href);
  const { createScope, bindScopeParent } = await load('dsh-scope');
  const { default: SystemPrompt } = await load('dsh-system-prompt');
  const ctx = new Context();
  await ctx.plugin(SystemPrompt).await();
  await ctx.plugin(ToolsService).await();
  const preset = {}, guarded = {}, unrelated = {};
  const scoped = createScope(ctx, preset);
  bindScopeParent(guarded, preset);
  await scoped.ctx.plugin({ apply, inject }).await();
  const inert = name => ({ ...trashTool(ctx), name, async execute() { throw Error('Inert fixture'); } });
  ctx.tools.register(inert('future_global_tool'));
  ctx.tools.register(inert('apply_patch'));
  await scoped.ctx.plugin({ inject: ['tools'], apply(local) { local.tools.register(inert('read')); } }).await();
  const check = (name, agent) => ctx.tools.checkGuards({ name, agent });
  assert.ok(check('future_global_tool', guarded));
  assert.ok(check('apply_patch', guarded));
  assert.equal(check('future_global_tool', unrelated), undefined);
  assert.equal(check('read', guarded), undefined);
  assert.equal(check('trash_file', guarded), undefined);
  assert.equal(ctx.tools.get('trash_file', unrelated), undefined);
  const pipeline = new ToolExecutionPipeline(ctx);
  const prepare = (name, agent) => pipeline.prepare({ callId: 'test-guard', name, arguments: {}, agent,
    signal: new AbortController().signal });
  const blocked = await prepare('future_global_tool', guarded);
  assert.equal(blocked.kind, 'post-result');
  assert.match(blocked.result.error.message, /does not allow this tool/);
  assert.equal((await prepare('read', guarded)).kind, 'dispatch');
  assert.equal((await prepare('future_global_tool', unrelated)).kind, 'dispatch');
  await scoped.dispose();
  assert.equal(ctx.tools.get('trash_file', guarded), undefined);
});

test('bundle patch mounts the reviewed tools in an isolated DSH loader', {
  skip: !process.env.DSH_INSTALL_DIR,
}, async () => {
  const anchor = path.join(process.env.DSH_INSTALL_DIR, 'package.json');
  const require = createRequire(anchor);
  const resolve = spec => pathToFileURL(require.resolve(spec)).href;
  const load = id => import(resolve(`@deepseek-ai/${id}`));
  const { composeEntries, evaluatePluginCompatibility, getDshRuntimeVersion } = await load('dsh-app-boot');
  const { default: Loader, EntryTree, Group } = await load('cordis-plugin-loader');
  const { auditRows, leakedServices } = await load('dsh-agent-preset-registry');
  const { Context } = await load('cordis');
  const { createScope, bindScopeParent } = await load('dsh-scope');
  const { ToolsService } = await load('dsh-tools');
  const { default: SystemPrompt } = await load('dsh-system-prompt');
  const yaml = createRequire(resolve('@deepseek-ai/dsh-app-boot'))('js-yaml');
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const patch = yaml.load(await readFile(new URL(manifest.dsh.bundle.patch, new URL('../', import.meta.url)), 'utf8'));
  assert.equal(manifest.engines.dsh, getDshRuntimeVersion());
  assert.equal(evaluatePluginCompatibility(manifest), undefined);
  const [row, ...extra] = composeEntries([patch]);
  assert.equal(extra.length, 0);
  assert.equal(row.name, '@deepseek-ai/dsh-agent-preset');
  assert.equal(row.config.id, 'rm2trash');
  assert.equal(row.config.plugins.find(item => item.id === 'tool-fs')?.config.applyPatch, false);

  const ctx = new Context();
  ctx.baseUrl = pathToFileURL(anchor).href;
  await ctx.plugin(Loader).await();
  ctx.loader.builtins.group = Group;
  await ctx.plugin(SystemPrompt).await();
  await ctx.plugin(ToolsService).await();
  // Stand-ins for the shared Host seams. No profile, model, or UI is started.
  for (const service of ['fs', 'workingDirectory', 'subprocess', 'attachments', 'userQuestions',
    'agents', 'llm', 'tokenMeter', 'sessions']) ctx.provide(service, {});
  ctx.provide('sessionProjections', { async register() {} });
  ctx.provide('commands', { register: () => () => {} });
  const preset = {}, agent = {};
  const owner = ctx.plugin({ inject: ['loader'], apply() {} });
  await owner.await();
  const scoped = createScope(owner.ctx, preset);
  bindScopeParent(agent, preset);
  await scoped.ctx.fiber.await();
  const tree = new EntryTree(scoped.ctx);
  const resolveRows = rows => rows.map(item => item.group ? { ...item, config: resolveRows(item.config) }
    : { ...item, name: item.name === manifest.name ? new URL(manifest.exports['.'], new URL('../', import.meta.url)).href : resolve(item.name) });
  try {
    await tree.root.update(resolveRows(row.config.plugins));
    await tree.await();
    assert.equal([...tree.entries()].length, row.config.plugins.length + 2); // Two compaction children.
    assert.deepEqual(await auditRows(tree), { failed: [], pending: [] });
    assert.deepEqual(leakedServices(ctx, scoped.ctx.fiber), []);
    assert.deepEqual(ctx.tools.definitions(), []);
    assert.equal(ctx.tools.checkGuards({ name: 'trash_file', agent }), undefined);
    assert.match(ctx.tools.checkGuards({ name: 'bash', agent })?.reason, /does not allow this tool/);
    assert.deepEqual(ctx.tools.definitions(agent).map(tool => tool.name).sort(), [
      'ask_user_question', 'edit', 'glob', 'grep', 'present', 'read', 'read_image', 'todo_write', 'trash_file', 'write',
    ]);
  } finally {
    await tree.root.stop();
    await scoped.dispose();
  }
});

test('Windows recycle is opt-in for isolated native validation; other platforms fail closed', () => {
  assert.equal(supportsTrash('darwin', ''), true);
  assert.equal(supportsTrash('win32', ''), false);
  assert.equal(supportsTrash('win32', '1'), true);
  assert.equal(supportsTrash('linux', '1'), false);
});

test('Windows compiler input is pinned and bundled', async () => {
  const text = file => readFile(new URL(file, import.meta.url), 'utf8');
  const native = await text('../src/native.js');
  const script = await text('../src/windows-recycle.ps1');
  const sha = createHash('sha256').update(script).digest('hex');
  assert.ok(native.includes(sha));
  assert.match(script, /flags & RecycleIfPossible/);
  assert.match(script, /created == IntPtr.Zero/);
  assert.doesNotMatch(script, /Remove-Item|System\.IO\.File\.Delete/);
  const manifest = JSON.parse(await text('../package.json'));
  assert.ok(manifest.files.includes('src'));
  assert.equal(manifest.exports['.'], './src/index.js');
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml');
});

test('macOS native trash smoke: disposable fixture only', {
  skip: process.platform !== 'darwin' || process.env.DSH_RM2TRASH_SMOKE !== '1',
}, async () => {
  const dir = await mkdtemp(path.join(await realpath(tmpdir()), 'dsh-rm2trash-smoke-'));
  const fixture = path.join(dir, `${path.basename(dir)}-fixture [测试] \`-.txt`);
  await writeFile(fixture, 'DISPOSABLE TEST FIXTURE', { flag: 'wx' });
  const selected = await inspectTarget(dir, fixture);
  assert.equal(selected.absolute, fixture);
  assert.match(selected.absolute, /\/dsh-rm2trash-smoke-[^/]+\/dsh-rm2trash-smoke-[^/]+-fixture/);
  await performTrash(await prepareTrash(selected.absolute));
  await assert.rejects(lstat(fixture), { code: 'ENOENT' });
  await rmdir(dir);
});
