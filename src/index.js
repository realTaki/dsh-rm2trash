import path from 'node:path';
import { permanentlyDeleteFile, protectedProvider } from './fs-backend.js';
import { parseRmCommand } from './rm-command.js';
import { inspectTarget, targetPath } from './target.js';

export const name = 'dsh-rm2trash';
export const inject = ['tools'];

function error(message) { return new Error(message); }

function scope(ctx, exec, workdir) {
  const session = exec.agent?.session;
  const root = session?.header?.cwd;
  const policy = root && ctx.get('sandboxPolicy')?.resolve({ session });
  const fs = ctx.get('fs');
  if (!root || policy?.workspaceRoot !== root || policy.mode !== 'danger-full-access') {
    throw error('File removal requires full access to the original workspace. No permission escalation is requested.');
  }
  if (fs?.[protectedProvider] !== true) throw error('The protected filesystem is not active; refusing deletion.');
  const cwd = ctx.get('workingDirectory')?.get(session) ?? root;
  if (path.relative(root, cwd) !== '') targetPath(root, cwd);
  const base = workdir && workdir !== '.' && workdir !== root ? operand(root, cwd, workdir) : workdir === root ? root : cwd;
  return { root, base, policy, fs };
}

function operand(root, base, input) {
  // Accept ./ paths, but do not erase .. or symlinks by normalizing before validation.
  const p = process.platform === 'win32' ? input.replaceAll('\\', '/') : input;
  const relative = !path.isAbsolute(input);
  const cleaned = p.replace(/^(?:\.\/)+/, '');
  if (relative) targetPath(base, cleaned);
  return targetPath(root, relative ? path.join(base, cleaned) : cleaned).absolute;
}

export function recycleBatch(ctx, exec, paths, { force = false, workdir } = {}) {
  return removeBatch(ctx, exec, paths, { force, workdir });
}

async function removeBatch(ctx, exec, paths, { force = false, workdir, permanent = false }) {
  const { signal } = exec;
  signal.throwIfAborted();
  if (!Array.isArray(paths) || paths.length > 100) throw error('Specify at most 100 literal file paths.');
  const { root, base, fs, policy } = scope(ctx, exec, workdir);
  if (permanent && typeof fs[permanentlyDeleteFile] !== 'function') throw error('Explicit permanent deletion is not available.');
  const todo = new Map();
  const missing = [];
  // Check all paths and versions before the first effect; commits are not atomic as a batch.
  for (const input of paths) {
    signal.throwIfAborted();
    const absolute = operand(root, base, input);
    if (todo.has(absolute) || missing.includes(absolute)) continue;
    try {
      const inspected = await inspectTarget(root, absolute);
      const target = await fs.resolve(absolute);
      if (target.targetKey !== inspected.absolute) throw error('The target changed while resolving it.');
      const version = (await fs.stat(target, signal))?.version;
      if (!version) throw error('Could not verify the file version.');
      todo.set(absolute, { target, inspected, version });
    } catch (e) {
      if (force && !permanent && e.code === 'ENOENT') missing.push(absolute);
      else throw e;
    }
  }
  const removed = [];
  for (const [absolute, { target, inspected, version }] of todo) {
    try {
      signal.throwIfAborted();
      if ((await inspectTarget(root, absolute)).identity !== inspected.identity) throw error('The file changed after preflight.');
      if (permanent) await fs[permanentlyDeleteFile](target, { version }, inspected, signal, policy);
      else await fs.deleteFile(target, { version }, signal, policy);
      removed.push(absolute);
    } catch (e) {
      const action = permanent ? 'permanently deleting' : 'recycling';
      const already = permanent ? 'permanently deleted' : 'recycled';
      const check = permanent ? 'Check the original path; do not retry automatically.' : 'Check the original path and system trash before trying again.';
      throw error(`Could not finish ${action} ${JSON.stringify(absolute)}: ${e.message}\nAlready ${already}: ${JSON.stringify(removed)}. ${check}`);
    }
  }
  return permanent ? { permanentlyDeleted: removed } : { trashed: removed, missing };
}

const result = {
  schema: { type: 'object', required: ['trashed', 'missing'], additionalProperties: false,
    properties: { trashed: { type: 'array', items: { type: 'string' } }, missing: { type: 'array', items: { type: 'string' } } } },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
};

export function trashTool(ctx, toolName = 'trash_file') {
  return {
    name: toolName,
    description: 'Move a specified regular file in the original workspace to system trash without a confirmation dialog. No directories, links, or permanent fallback.',
    parameters: { path: { type: 'string', required: true, description: 'One literal regular-file path, absolute or relative to the current workdir.' } },
    presentCall: () => ({ card: 'generic', title: '移到系统回收站', kind: 'other' }),
    output: result,
    async execute(args, exec) { return recycleBatch(ctx, exec, [args.path]); },
  };
}

const permanentResult = { type: 'object', required: ['permanentlyDeleted'], additionalProperties: false,
  properties: { permanentlyDeleted: { type: 'array', items: { type: 'string' } } } };

export function wrappedBashTool(ctx, toolName = 'bash') {
  return {
    name: toolName,
    description: 'Remove literal regular workspace files. Ordinary rm moves files to system trash; rm --permanent -- <paths> skips trash and is irreversible. No shell or recursive removal.',
    parameters: {
      command: { type: 'string', required: true, description: 'One rm command with literal file operands. Quote paths with spaces. Use --permanent -- with no other options only when the user explicitly asks for permanent deletion.' },
      workdir: { type: 'string', description: 'Optional working directory within the original session workspace.' },
    },
    presentCall(args) {
      let title;
      try { title = parseRmCommand(args.command).permanent ? 'rm → 永久删除（不可恢复）' : 'rm → 系统回收站'; }
      catch { title = 'rm'; }
      return { card: 'terminal', title, description: args.command, cwd: args.workdir };
    },
    output: { ...result, schema: { oneOf: [result.schema, permanentResult] } },
    async execute(args, exec) {
      const { paths, force, permanent } = parseRmCommand(args.command);
      return removeBatch(ctx, exec, paths, { force, permanent, workdir: args.workdir });
    },
  };
}

export function apply(ctx, config = {}) {
  ctx.tools.register(trashTool(ctx, config.toolName));
  ctx.tools.register(wrappedBashTool(ctx, config.bashToolName));
}
