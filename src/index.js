import { randomUUID } from 'node:crypto';
import { inspectTarget } from './target.js';
import { prepareTrash, performTrash, supportsTrash } from './native.js';

export const name = 'dsh-rm2trash';
export const inject = ['tools'];
export const toolName = 'trash_file';

// Only reviewed tools mounted in this preset (not same-name Host globals).
const allowed = new Set(['read', 'read_image', 'write', 'edit', 'glob', 'grep',
  'ask_user_question', 'todo_write', 'present', toolName]);
const denial = 'The Safe trash preset does not allow this tool. Use trash_file and get confirmation for each removal. Do not use commands, scripts, patches, or other tools to remove files.';

export function guardFor(tools) {
  return ({ name, agent, toolSet }) => {
    if (!agent || !allowed.has(name)) return denial;
    const selected = tools.get(name, agent, toolSet);
    if (!selected || selected === tools.get(name)) return denial;
  };
}

const approve = 'Move to system trash';
const reject = 'Keep file';

async function confirm(questions, { agent, signal }, absolute) {
  const id = randomUUID();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
  const question = 'Move this file to the system trash?';
  // Render the path literally even when it contains Markdown punctuation.
  const ticks = '`'.repeat(Math.max(3, ...Array.from(absolute.matchAll(/`+/g), m => m[0].length + 1)));
  const detail = `${ticks}\n${absolute}\n${ticks}`;
  let response;
  try {
    response = await questions.ask({ agent, signal: deadline, questions: [{
      id, question, detail, header: 'Confirm file removal',
      options: [{ label: reject }, { label: approve }],
      intent: { kind: 'approval', approve, reject, display: {
        question: { en: question, zh: '要把这份文件移到系统回收站吗？' },
        detail: { en: detail, zh: detail },
        approve: { en: approve, zh: '移到系统回收站' },
      } },
    }] });
  } catch {
    throw new Error('No confirmation received (cancelled, timed out, or no connected answerer). No file was moved.');
  }
  if (deadline.aborted || response?.answers?.length !== 1) return false;
  const [answer] = response.answers;
  return answer?.id === id && Array.isArray(answer.selected) && answer.selected.length === 1
    && answer.selected[0] === approve && answer.custom === undefined;
}

export function trashTool(ctx, { inspect = inspectTarget, prepare = prepareTrash, supported = supportsTrash } = {}) {
  const rootFor = agent => {
    const session = agent?.session;
    const root = session?.header?.cwd;
    const policy = session && ctx.get('sandboxPolicy')?.resolve({ session });
    if (!root || policy?.workspaceRoot !== root) throw new Error('Cannot verify the original session directory. No file was moved.');
    // The OS destination is outside the workspace. Do not escape confinement or
    // request a broader sandbox to make a move possible.
    if (policy.mode !== 'danger-full-access') {
      throw new Error('System trash is unavailable in read-only or workspace-write sessions. No file was moved.');
    }
    return root;
  };

  return {
    name: toolName,
    description: 'Use only when the user asks to remove a specific file. After the user confirms its absolute path, move it to the system trash. Refusal, timeout, and failure never fall back to permanent deletion.',
    parameters: { path: { type: 'string', required: true, description: 'One literal regular-file path inside the original session directory (relative or absolute). No directories, links, or patterns.' } },
    // Exclusive by default. Confirmation and native execution have separate deadlines.
    presentCall: () => ({ card: 'generic', title: approve, kind: 'other' }),
    output: {
      schema: { type: 'object', required: ['status', 'path'], additionalProperties: false,
        properties: { status: { type: 'string', enum: ['trashed', 'not_confirmed'] }, path: { type: 'string' } } },
      render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
    },
    async execute(args, exec) {
      const { agent, signal } = exec;
      signal.throwIfAborted();
      if (!supported()) throw new Error('No supported system trash is enabled on this platform. No file was moved.');
      const root = rootFor(agent);
      const questions = ctx.get('userQuestions');
      if (!questions) throw new Error('User confirmation is unavailable. No file was moved.');
      const first = await inspect(root, args.path);
      const recycle = await prepare(first.absolute);
      if (!await confirm(questions, exec, first.absolute)) return { status: 'not_confirmed', path: first.absolute };
      signal.throwIfAborted();
      const current = await inspect(rootFor(agent), first.absolute);
      if (first.absolute !== current.absolute || first.identity !== current.identity) {
        throw new Error('The file or an ancestor changed during confirmation. No file was moved.');
      }
      rootFor(agent);
      signal.throwIfAborted();
      await performTrash(recycle);
      return { status: 'trashed', path: first.absolute };
    },
  };
}

export function apply(ctx) {
  ctx.tools.guard(guardFor(ctx.tools));
  ctx.tools.register(trashTool(ctx));
}
