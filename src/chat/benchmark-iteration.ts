import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { Check } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/value/index.mjs';
import { Type } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs';
import { isInsidePath, pathApi, pathKey } from '../platform.ts';
import { decide, physicalPath, shellToolNames } from './permissions.ts';
import type { ChatExtension, ConversationContext } from './types.ts';

type Attempt = { evidence: string; hypothesis: string; metric: number | null; verdict: 'baseline' | 'keep' | 'discard' | 'crash' };
type Run = {
  id: string; goal: string; project: string; commandHash: string; locked: { file: string; hash: string }[];
  direction: 'min' | 'max'; rounds: number; patience: number; minDelta: number;
  attempts: Attempt[]; best: number | null; stale: number; stop?: 'budget' | 'plateau' | 'manual';
};

const evidenceTools = new Set<string>(shellToolNames);
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const parameters = Type.Object({
  action: Type.Union([Type.Literal('start'), Type.Literal('record'), Type.Literal('status'), Type.Literal('stop')]),
  name: Type.String({pattern: '^[a-z0-9][a-z0-9-]{0,39}$'}),
  goal: Type.Optional(Type.String({minLength: 1, maxLength: 500})),
  command: Type.Optional(Type.String({minLength: 1, maxLength: 1000})),
  lockedFiles: Type.Optional(Type.Array(Type.String({minLength: 1, maxLength: 500}), {minItems: 1, maxItems: 8})),
  direction: Type.Optional(Type.Union([Type.Literal('min'), Type.Literal('max')])),
  rounds: Type.Optional(Type.Integer({minimum: 1, maximum: 50})),
  patience: Type.Optional(Type.Integer({minimum: 1, maximum: 50})),
  minDelta: Type.Optional(Type.Number({minimum: 0})),
  hypothesis: Type.Optional(Type.String({minLength: 1, maxLength: 300})),
});

export type BenchmarkReceipt = { id: string; callId: string; runId: string; validFiles: boolean; metric: number | null; passed: boolean };
type Scope = { store: ConversationContext['store']; conversationId: string; project: string; runtime: string; protectedRoots: readonly string[] };
const runKey = (id: string, name: string) => `chat:benchmark:${id}:${name}`;
const activeKey = (id: string) => `chat:benchmark-active:${id}`;

function fingerprint(scope: Scope, file: string) {
  if (pathApi.isAbsolute(file) || /[:\u0000]/.test(file) || file.split(pathApi.sep === '\\' ? /[\\/]/ : /\//).some(part => part === '..' || !part)) {
    throw Error('评估文件必须是项目内允许读取的相对路径');
  }
  const root = physicalPath(scope.project);
  const target = pathApi.resolve(scope.project, file);
  const path = physicalPath(target);
  if (!root || !path || !isInsidePath(root, path)
      || decide({tool:'read', args:{path:target}, mode:'ask', project:scope.project, runtime:scope.runtime, protectedRoots:scope.protectedRoots}).decision !== 'allow') {
    throw Error('评估文件必须是项目内允许读取的相对路径');
  }
  const entry = statSync(path, {bigint:true});
  if (!entry.isFile() || entry.size > 4 * 1024 * 1024) throw Error('评估文件必须为不超过 4 MiB 的本地文件');
  return {hash:hash(readFileSync(path)), version:[pathKey(path), entry.dev, entry.ino, entry.size, entry.mtimeNs, entry.ctimeNs].join(':')};
}

function activeRun(scope: Scope) {
  const name = scope.store.getState<string>(activeKey(scope.conversationId));
  const run = name && scope.store.getState<Run>(runKey(scope.conversationId, name));
  return run && !run.stop ? run : null;
}

/** Capture evaluator identity during native Shell execution, independently of display receipts. */
export function observeBenchmarkShell(scope: Scope, callId: string, command: string, cwd: string) {
  const run = activeRun(scope);
  if (!run || run.commandHash !== hash(command.trim())) return;
  const capture = () => {
    const actual = physicalPath(cwd), project = physicalPath(scope.project);
    if (!actual || !project || run.project !== pathKey(actual) || run.project !== pathKey(project)) return;
    try {
      const files = run.locked.map(asset => fingerprint(scope, asset.file));
      if (files.every((file, i) => file.hash === run.locked[i]!.hash)) return files.map(file => file.version);
    } catch { /* An inaccessible evaluator invalidates the receipt. */ }
  };
  const before = capture();
  return (output: string, success: boolean): BenchmarkReceipt => {
    const after = capture();
    const scores = Array.from(output.matchAll(/^metric:([^\r\n]*)\r?$/gim));
    const guards = Array.from(output.matchAll(/^guardrails:([^\r\n]*)\r?$/gim));
    const score = scores[0]?.[1]?.trim() ?? '';
    const guard = guards[0]?.[1]?.trim();
    const numeric = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(score) ? Number(score) : NaN;
    const metric = success && scores.length === 1 && guards.length === 1 && (guard === 'PASS' || guard === 'FAIL') && Number.isFinite(numeric) ? numeric : null;
    return {id:randomUUID(), callId, runId:run.id, validFiles:!!before && !!after && before.every((version, i) => version === after[i]), metric, passed:guard === 'PASS'};
  };
}

export function benchmarkIteration(): ChatExtension {
  return { name: 'benchmark-iteration', tools(ctx) {
    if (ctx.conversation.origin !== 'user' || ctx.access() !== 'edit') return [];
    return [{ name: 'benchmark_iteration', label: '比较基准试跑', parameters,
      description: 'Track a bounded benchmark in this coding session. Start with an agreed goal, fixed local shell command, protected evaluation files, direction and round budget. Immediately after each run use record to read the last real shell tool receipt. The evaluator must print metric and guardrails lines. This tool only tracks results.',
      async execute(_id, args) {
        const turnId = ctx.turnId();
        if (ctx.access() !== 'edit' || !turnId) throw Error('只有当前可编辑的编程轮次可以管理试跑');
        if (!Check(parameters, args)) throw Error('试跑参数无效');
        const scope = {store:ctx.store, conversationId:ctx.conversation.id, project:ctx.conversation.project, runtime:ctx.runtime, protectedRoots:ctx.settings.protectedRoots};
        const key = runKey(scope.conversationId, args.name);
        const project = pathKey(physicalPath(scope.project) ?? scope.project);
        let run = ctx.store.getState<Run>(key);
        if (run && run.project !== project) throw Error('试跑属于另一项目');
        if (args.action === 'start') {
          if (run) throw Error('该名称已有试跑，查看状态或使用新名称');
          if (activeRun(scope)) throw Error('先结束当前会话中的活动试跑');
          const command = args.command?.trim(), goal = args.goal?.trim();
          const {direction, rounds, lockedFiles} = args;
          if (!command || !goal || !direction || !rounds || !lockedFiles || !Number.isFinite(args.minDelta ?? 0)) {
            throw Error('开始试跑需要目标、固定命令、评估文件、方向和轮数');
          }
          run = { id: randomUUID(), goal, project, commandHash: hash(command),
            locked: [...new Set(lockedFiles)].map(file => ({file, hash: fingerprint(scope, file).hash})),
            direction, rounds, patience: Math.min(args.patience ?? 8, rounds), minDelta: args.minDelta ?? 0,
            attempts: [], best: null, stale: 0 };
          ctx.store.setState(activeKey(scope.conversationId), args.name);
          ctx.store.setState(key, run);
        } else {
          if (!run) throw Error('找不到当前会话的试跑');
          if (args.action === 'stop' && !run.stop) { run.stop = 'manual'; ctx.store.setState(key, run); }
          if (args.action === 'record') {
            const hypothesis = args.hypothesis?.trim();
            if (!hypothesis) throw Error('请记录此次试跑验证的假设');
            const block = ctx.currentBlocks?.().findLast(item => item.kind === 'tool' && !item.parentToolCallId && evidenceTools.has(item.name));
            const found = ctx.benchmarkReceipt?.();
            if (!block || block.kind !== 'tool' || block.status === 'running' || block.status === 'denied' || !found || block.id !== `tool:${found.callId}` || found.runId !== run.id) {
              if (run.stop) throw Error('试跑已停止，请查看状态');
              throw Error('先用现有 Shell 工具运行原评估命令，再直接登记该次回执');
            }
            if (!run.attempts.some(item => item.evidence === found.id)) {
              if (run.stop) throw Error('试跑已停止，请查看状态');
              if (!found.validFiles || run.locked.some(asset => fingerprint(scope, asset.file).hash !== asset.hash)) throw Error('评估文件已改变或 Shell 工作目录不符，不能比较此次结果');
              const metric = block.status === 'done' ? found.metric : null;
              const {passed} = found;
              const best = run.best;
              const gain = metric === null || best === null ? 0 : run.direction === 'min' ? best - metric : metric - best;
              const verdict = metric === null ? 'crash' : !passed ? 'discard' : best === null ? 'baseline'
                : gain > 0 && gain >= run.minDelta ? 'keep' : 'discard';
              if (verdict === 'baseline' || verdict === 'keep') { run.best = metric; run.stale = 0; }
              else run.stale++;
              run.attempts.push({ evidence: found.id, hypothesis, metric, verdict });
              if (run.attempts.length >= run.rounds + 1) run.stop = 'budget';
              else if (run.stale >= run.patience) run.stop = 'plateau';
              ctx.store.setState(key, run);
            }
          }
        }
        const { id: _runId, commandHash: _commandHash, project: _project, locked, ...summary } = run;
        return { content: [{type:'text', text:JSON.stringify({...summary, lockedFiles:locked.map(asset => asset.file)})}], details:{} };
      },
    }];
  } };
}
