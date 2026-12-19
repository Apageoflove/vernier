import { runSupervisorPlan, type PlanNode } from './supervisor-plan.ts';
import { Type } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs';
import type { ChatExtension, ConversationContext } from './types.ts';
import type { SupervisorRoutingTier } from './supervisor-routing.ts';

export const supervisorRoleTiers = { explorer: 'T1', writer: 'T2', verifier: 'T3' } as const;

export type SupervisorSpawnInput = {
  requestId: string;
  tier: SupervisorRoutingTier | 'default';
  role: keyof typeof supervisorRoleTiers;
  task: string;
  acceptance: string;
  allowedPaths?: string[];
  verifyRunId?: string;
  tokenLimit: number;
};

export interface SupervisorOperations {
  spawn(ctx: ConversationContext, input: SupervisorSpawnInput): Promise<unknown>;
  send(ctx: ConversationContext, runId: string, requestId: string, text: string): Promise<unknown>;
  wait(ctx: ConversationContext, runId: string, timeoutMs: number, signal?: AbortSignal): Promise<unknown>;
  transcript(ctx: ConversationContext, runId: string, after: number, limit: number): unknown;
}

const id = Type.String({ minLength: 1, maxLength: 80, pattern: '^[A-Za-z0-9._:-]+$' });
const range = (minimum: number, maximum: number) => Type.Integer({ minimum, maximum });
const text = (maxLength: number) => Type.String({ minLength: 1, maxLength });
const fieldOf = <const T extends string>(values: readonly T[]) => Type.Union(values.map(value => Type.Literal(value)));
const result = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }], details: value });

export function supervisorTools(operations: SupervisorOperations, enabled: (ctx: ConversationContext) => boolean): ChatExtension {
  return {
    name: 'supervisor',
    tools(ctx) {
      if (!enabled(ctx)) return [];
      return [{
        name: 'spawn_bot', label: '派发子代理',
        description: '在当前运行树内派发一个独立子代理并立即返回运行 ID。档位和预留 token 必填。显式选择 default 时，探索者使用 T1、写者 T2、核验者 T3，并要求该档位绑定具体模型。写者必须声明路径。重复操作使用同一 requestId。',
        parameters: Type.Object({
          requestId: id, tier: fieldOf(['default', 'T1', 'T2', 'T3']), role: fieldOf(['explorer', 'writer', 'verifier']),
          task: text(4096), acceptance: text(2048), verifyRunId: Type.Optional(id), allowedPaths: Type.Optional(Type.Array(text(256), { maxItems: 16 })),
          tokenLimit: range(1, 2_000_000),
        }, { additionalProperties: false }),
        async execute(_toolCall, params) { return result(await operations.spawn(ctx, params as SupervisorSpawnInput)); },
      }, {
        name: 'run_plan', label: '按依赖调度',
        description: '仅用于存在独立分支的复杂任务。按 after 等待成功回执，并发最多三项。verify 指定图内写者并自动等待封存差异。依赖只保证顺序，不传递工作树。运行中请原样重查，改图会建立新请求。拒绝或失败时停止相关分支，核对回执，禁止自动合并。',
        parameters: Type.Object({nodes: Type.Array(Type.Object({
          requestId: Type.String({pattern:'^[a-zA-Z0-9_-]{1,32}$'}),role:fieldOf(['explorer','writer','verifier']),
          task:text(4096),acceptance:text(2048),tokenLimit:range(1,2_000_000),
          after:Type.Optional(Type.Array(id,{maxItems:7})),verify:Type.Optional(id),
          allowedPaths:Type.Optional(Type.Array(text(256),{maxItems:16})),
        },{additionalProperties:false}),{minItems:2,maxItems:8})},{additionalProperties:false}),
        async execute(_toolCall,params,signal) {
          return result(await runSupervisorPlan(ctx,operations,(params as {nodes:PlanNode[]}).nodes,signal));
        },
      }, {
        name: 'send', label: '向子代理发送',
        description: '向当前运行树中已授权的子代理发送一条内部消息，重复操作使用同一 requestId。',
        parameters: Type.Object({ runId: id, requestId: id, text: text(4096) }, { additionalProperties: false }),
        async execute(_toolCall, params) {
          const { runId, requestId, text } = params as { runId: string; requestId: string; text: string };
          return result(await operations.send(ctx, runId, requestId, text));
        },
      }, {
        name: 'await', label: '等待子代理',
        description: '等待授权的子运行进入终态，超时或取消可稍后继续查询。',
        parameters: Type.Object({ runId: id, timeoutMs: Type.Optional(range(0, 30_000)) }, { additionalProperties: false }),
        async execute(_toolCall, params, signal) {
          const { runId, timeoutMs = 5000 } = params as { runId: string; timeoutMs?: number };
          return result(await operations.wait(ctx, runId, timeoutMs, signal));
        },
      }, {
        name: 'read_transcript', label: '读取子运行记录',
        description: '按序读取授权子运行的内部消息和公开回执，after 为上一页最后一条序号。',
        parameters: Type.Object({ runId: id, after: Type.Optional(range(0, Number.MAX_SAFE_INTEGER)), limit: Type.Optional(range(1, 20)) }, { additionalProperties: false }),
        async execute(_toolCall, params) {
          const { runId, after = 0, limit = 10 } = params as { runId: string; after?: number; limit?: number };
          return result(operations.transcript(ctx, runId, after, limit));
        },
      }];
    },
  };
}

/** The child can report only against the host-bound run; the model supplies no target identifier. */
export function supervisorDiff(read: (cursor: number) => unknown) {
  return {
    name: 'read_verification', label: '读取待核验差异',
    description: '分段读取宿主封存的待核验差异。先传 cursor=0，随后传响应中的 next，直至 done。',
    parameters: Type.Object({ cursor: range(0, 2_000_000) }, { additionalProperties: false }),
    async execute(_toolCall: string, { cursor }: { cursor: number }) { return result(read(cursor)); },
  };
}

export type SupervisorReportInput = { summary: string; evidence: string[]; verdict?: 'pass' | 'fail' };

export function supervisorReport(publish: (report: SupervisorReportInput) => Promise<unknown>) {
  return {
    name: 'report', label: '提交子运行报告',
    description: '提交当前子运行的简明结果和可验证证据。独立核验角色必须提供 pass 或 fail 判定。',
    parameters: Type.Object({ summary: text(2048), evidence: Type.Array(text(512), { minItems: 1, maxItems: 8 }), verdict: Type.Optional(fieldOf(['pass', 'fail'])) }, { additionalProperties: false }),
    async execute(_toolCall: string, report: SupervisorReportInput) {
      return result(await publish(report));
    },
  };
}
