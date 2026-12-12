import path from 'node:path';
import { protectedProvider } from './fs-backend.js';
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
    throw error('System trash requires full access to the original workspace. No permission escalation is requested.');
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

export async function recycleBatch(ctx, exec, paths, { force = false, workdir } = {}) {
  exec.signal.throwIfAborted();
  if (!Array.isArray(paths) || paths.length > 100) throw error('Specify at most 100 literal file paths.');
  const { root, base, fs, policy } = scope(ctx, exec, workdir);
  const todo = new Map();
  const missing = [];
  // Preflight the entire batch before committing any effect. Each commit also
  // revalidates; failure partway through a batch does not undo prior recycling.
  for (const input of paths) {
    const absolute = operand(root, base, input);
    if (todo.has(absolute) || missing.includes(absolute)) continue;
    try {
      const inspected = await inspectTarget(root, absolute);
      const target = await fs.resolve(absolute);
      if (target.targetKey !== inspected.absolute) throw error('The target changed while resolving it.');
      todo.set(absolute, { target, inspected });
    } catch (e) {
      if (force && e.code === 'ENOENT') missing.push(absolute);
      else throw e;
    }
  }
  const trashed = [];
  for (const [absolute, { target, inspected }] of todo) {
    try {
      exec.signal.throwIfAborted();
      const version = (await fs.stat(target, exec.signal))?.version;
      if (!version || (await inspectTarget(root, absolute)).identity !== inspected.identity) {
        throw error('The file changed after preflight.');
      }
      await fs.deleteFile(target, { version }, exec.signal, policy);
      trashed.push(absolute);
    } catch (e) {
      throw error(`Could not finish recycling ${JSON.stringify(absolute)}: ${e.message}\nAlready recycled: ${JSON.stringify(trashed)}. Check the original path and system trash before trying again.`);
    }
  }
  return { trashed, missing };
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

export function wrappedBashTool(ctx) {
  return {
    name: 'bash',
    description: 'Restricted terminal removal: a single literal rm command is routed to system trash. No shell, other commands, directories, or permanent deletion. Quote paths containing spaces.',
    parameters: {
      command: { type: 'string', required: true, description: 'One rm command with literal file operands, e.g. rm -f -- "draft 1.txt" "draft 2.txt".' },
      workdir: { type: 'string', description: 'Optional working directory within the original session workspace.' },
    },
    presentCall: args => ({ card: 'terminal', title: 'rm → 系统回收站', description: args.command, cwd: args.workdir }),
    output: result,
    async execute(args, exec) {
      const { paths, force } = parseRmCommand(args.command);
      return recycleBatch(ctx, exec, paths, { force, workdir: args.workdir });
    },
  };
}

export function apply(ctx, config = {}) {
  ctx.tools.register(trashTool(ctx, config.toolName));
  ctx.tools.register(wrappedBashTool(ctx));
}
