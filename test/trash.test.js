import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { protectedProvider } from '../src/fs-backend.js';
import { trashTool, wrappedBashTool } from '../src/index.js';
import { prepareTrash, performTrash, supportsTrash } from '../src/native.js';
import { inspectTarget, targetPath } from '../src/target.js';

async function sandbox(t) {
  // Keep fixtures outside the current workspace, with a distinct mock trash.
  const root = await mkdtemp(path.join(await realpath(tmpdir()), 'dsh-rm2trash-unit-'));
  const quarantine = path.join(root, 'test-destination');
  await mkdir(quarantine);
  const created = [];
  const add = async (name, create = p => writeFile(p, 'fixture', { flag: 'wx' }), remove = unlink) => {
    const absolute = path.join(root, name);
    await create(absolute);
    created.unshift([absolute, remove]);
    return absolute;
  };
  t.after(async () => {
    for (const [absolute, remove] of created) await remove(absolute).catch(e => { if (e.code !== 'ENOENT') throw e; });
    await rmdir(quarantine);
    await rmdir(root);
  });
  const session = { header: { cwd: root } };
  const signal = new AbortController().signal;
  const calls = [];
  const fs = {
    [protectedProvider]: true,
    async resolve(p) { return { targetKey: p }; },
    async stat() { return { version: 'v1' }; },
    async deleteFile(target, guard, received, policy) {
      assert.deepEqual(guard, { version: 'v1' });
      assert.equal(received, signal);
      assert.equal(policy.workspaceRoot, root);
      await add(path.join('test-destination', path.basename(target.targetKey)), p => rename(target.targetKey, p));
      calls.push(target.targetKey);
    },
  };
  let mode = 'danger-full-access';
  const ctx = { get(key) {
    if (key === 'fs') return fs;
    if (key === 'sandboxPolicy') return { resolve: () => ({ workspaceRoot: root, mode }) };
    if (key === 'workingDirectory') return { get: () => root };
    throw Error(`Unexpected dependency: ${key}`);
  } };
  return { fs, add, calls, root, ctx, exec: { agent: { session }, signal }, mode: x => { mode = x; } };
}

test('both adapters use only protected versioned FS and do not ask for confirmation', async t => {
  const h = await sandbox(t);
  const a = await h.add('旧草稿 [a].docx');
  const b = await h.add('-draft');
  const c = await h.add('single.docx');
  assert.deepEqual(await wrappedBashTool(h.ctx).execute({ command: '/bin/rm -f -- "./旧草稿 [a].docx" -draft missing' }, h.exec),
    { trashed: [a, b], missing: [path.join(h.root, 'missing')] });
  assert.deepEqual(await trashTool(h.ctx).execute({ path: 'single.docx' }, h.exec), { trashed: [c], missing: [] });
  assert.deepEqual(h.calls, [a, b, c]);
});

test('unsafe shell syntax, bad members of a batch, and a stock provider never dispatch removal', async t => {
  const h = await sandbox(t);
  const valid = await h.add('valid.txt');
  await h.add('dir', mkdir, rmdir);
  await h.add('dir/inside.txt');
  const bash = wrappedBashTool(h.ctx);
  for (const command of ['rm valid.txt; true', 'rm valid.txt missing', 'rm -rf valid.txt dir',
    'rm valid.txt ../outside', 'rm *.txt', 'rm --permanent -- valid.txt',
    'node ignored.js', 'git clean -f', 'Remove-Item valid.txt']) {
    await assert.rejects(bash.execute({ command }, h.exec));
  }
  await assert.rejects(bash.execute({ command: 'rm valid.txt', workdir: 'dir/..' }, h.exec));
  h.mode('read-only');
  await assert.rejects(bash.execute({ command: 'rm valid.txt' }, h.exec), /requires full access/);
  h.mode('danger-full-access');
  h.fs[protectedProvider] = false;
  await assert.rejects(bash.execute({ command: 'rm valid.txt' }, h.exec), /not active/);
  assert.deepEqual(h.calls, []);
  assert.equal(await readFile(valid, 'utf8'), 'fixture');
});

test('regular-file inspection refuses directories, hard links and symlinks', async t => {
  const h = await sandbox(t);
  const valid = await h.add('valid.txt');
  const dir = await h.add('dir', mkdir, rmdir);
  assert.equal((await inspectTarget(h.root, valid)).absolute, valid);
  await assert.rejects(inspectTarget(h.root, dir));
  await h.add('hard', p => link(valid, p));
  await assert.rejects(inspectTarget(h.root, valid));
  if (process.platform !== 'win32') {
    await h.add('alias', p => symlink(dir, p));
    await assert.rejects(inspectTarget(h.root, 'alias/anything'));
  }
});

test('lexical paths reject escape, unsafe names and Windows aliases', () => {
  for (const candidate of ['../outside', './x', '/Matter-sibling/file', '/Matter', 'a/*', 'a\u202eb',
    'path\ncontinued', 'a//b', 'a/', 'a/.Trash/file', '/Matter/sub/../ok']) {
    assert.throws(() => targetPath('/Matter', candidate, 'darwin'));
  }
  for (const candidate of ['D:\\out.txt', '\\rooted.txt', 'C:drive-relative.txt', '\\\\server\\share\\x',
    '\\\\?\\C:\\Matter\\x', 'data.txt:stream', 'CON.txt', 'trailing. ', '$Recycle.Bin\\x']) {
    assert.throws(() => targetPath('C:\\Matter', candidate, 'win32'));
  }
});

test('native recycler refuses missing or uncertain receipts without retry', async () => {
  for (const native of [() => { throw Error('denied'); }, () => ({}),
    () => ({ stdout: 'RECYCLED\n\n' }), () => ({ stdout: 'RECYCLED\n', stderr: 'warning' })]) {
    let calls = 0;
    await assert.rejects(performTrash(async () => { ++calls; return native(); }), /Could not confirm system trash/);
    assert.equal(calls, 1);
  }
  assert.equal(supportsTrash('darwin', ''), true);
  assert.equal(supportsTrash('win32', ''), false);
  assert.equal(supportsTrash('win32', '1'), true);
  assert.equal(supportsTrash('linux', '1'), false);
});

test('Windows helper is integrity-pinned', async () => {
  const native = await readFile(new URL('../src/native.js', import.meta.url), 'utf8');
  const script = await readFile(new URL('../src/windows-recycle.ps1', import.meta.url));
  assert.ok(native.includes(createHash('sha256').update(script).digest('hex')));
  assert.doesNotMatch(script.toString(), /Remove-Item|System\.IO\.File\.Delete/);
});

test('macOS native trash smoke: disposable fixture only', {
  skip: process.platform !== 'darwin' || process.env.DSH_RM2TRASH_SMOKE !== '1',
}, async t => {
  const h = await sandbox(t);
  const fixture = await h.add(`${path.basename(h.root)}-fixture [测试] \`-.txt`);
  await performTrash(await prepareTrash((await inspectTarget(h.root, fixture)).absolute));
  await assert.rejects(lstat(fixture), { code: 'ENOENT' });
});
