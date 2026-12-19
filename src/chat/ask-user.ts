import { Type } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs';
import { rec } from './engine-stream.ts';
import type { ToolDefinition } from './types.ts';

/**
 * C2: `ask_user` — a structured question the model puts to the operator mid-turn.
 *
 * The tool's execute returns a promise the engine settles when the operator's next message arrives (or when
 * the turn is aborted). Nothing in here touches the engine: the pure parts (lock predicate, answer validation,
 * the question block) live here so they can be asserted without a session.
 */

/** Tools that change the project or run commands. Locked while a question is open. */
const WRITERS = new Set(['edit', 'write', 'powershell', 'bash', 'background_shell', 'notebook_edit']);

export type QuestionBlock = {
  kind: 'question';
  id: string;
  questionId: string;
  question: string;
  choices?: string[];
  /** undefined while open; the operator's text once answered; null when cancelled. */
  answer?: string | null;
  cancelled?: true;
};

/** Why `tool` is refused while a question is open, or null when it is not refused. */
export function writeLockReason(awaiting: boolean, tool: string): string | null {
  if (!awaiting || !WRITERS.has(tool)) return null;
  return `[ASK_USER_PENDING] 有一个提问等待用户回答，此时不能执行会改动文件或运行命令的操作（${tool}）。先等回答送达。`;
}

/** Validate the operator's reply against the question. Returns the normalised answer or an Error to throw. */
export function validateAnswer(reply: string, choices: readonly string[] | undefined): string {
  const text = reply.trim();
  if (!text) throw new Error('回答不能为空');
  if (!choices || choices.length === 0) return text;
  // Exact match first; then a case-insensitive match; then a unique substring match.
  const exact = choices.find((choice) => choice === text);
  if (exact !== undefined) return exact;
  const folded = text.toLowerCase();
  const ci = choices.filter((choice) => choice.toLowerCase() === folded);
  if (ci.length === 1) return ci[0]!;
  const partial = choices.filter((choice) => choice.toLowerCase().includes(folded));
  if (partial.length === 1) return partial[0]!;
  throw new Error(`回答不在可选项中，请选择：${choices.join(' / ')}`);
}

export type AskUserParams = {question: string; choices?: string[]};

export function parseAskUser(params: unknown): AskUserParams {
  const r = rec(params);
  const question = typeof r?.question === 'string' ? r.question.trim().slice(0, 2000) : '';
  const choices = Array.isArray(r?.choices)
    ? r.choices.flatMap((choice) => (typeof choice === 'string' && choice.trim() ? [choice.trim().slice(0, 200)] : [])).slice(0, 12)
    : undefined;
  return {question, ...(choices && choices.length ? {choices} : {})};
}

export const ASK_USER_TOOL_NAME = 'ask_user';

/**
 * The tool. `ask` suspends the turn and resolves with the operator's answer (null when cancelled). The
 * engine owns that promise; the tool only validates its input and formats the result.
 */
export function askUserTool(ask: (params: AskUserParams) => Promise<string | null>): ToolDefinition {
  return {
    name: ASK_USER_TOOL_NAME,
    label: '向用户提问',
    description: '当你缺少一个只有用户能给出的决定（选哪个分支、目标目录、是否继续有风险的操作）时，用这个工具提问，然后等待回答。提问期间不能改文件或运行命令。能自己查到的事实不要问；给出可选项时用户回答更快。',
    parameters: Type.Object({
      question: Type.String({minLength: 1, maxLength: 2000}),
      choices: Type.Optional(Type.Array(Type.String({minLength: 1, maxLength: 200}), {maxItems: 12})),
    }),
    execute: async (_id, params) => {
      const parsed = parseAskUser(params);
      if (!parsed.question) return {content: [{type: 'text', text: '提问不能为空'}], details: {}, isError: true};
      const answer = await ask(parsed);
      const text = answer === null
        ? '【用户取消了这次提问】用户中止了本轮，没有回答。不要再执行依赖这个回答的操作。'
        : `【用户回答】${answer}`;
      return {content: [{type: 'text', text}], details: {answer, cancelled: answer === null}};
    },
  };
}
