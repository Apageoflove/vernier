/** "我的执衡" 技能使用分区：从已持久化的轮次和路由决策回溯统计技能与 MCP 工具的使用情况。 */
import type { Turn, TurnBlock } from '../types.ts';
import type { InsightsDeps, SectionHandle } from './index.ts';

const DAY_MS = 86_400_000;
type ToolBlock = Extract<TurnBlock, { kind: 'tool' }>;

type SkillStat = {
  name: string;
  source: string;
  /** 显式调用：skill_view 成功/失败的调用，加上路由记录里的显式指定。 */
  calls: number;
  /** 路由激活注入（非显式）。 */
  activations: number;
  lastUsedAt: string | null;
  conversations: number;
  /** 指定天数窗口内的调用+激活次数。 */
  period: number;
  recent30: number;
  recent90: number;
  useful: number;
  useless: number;
  /** useful/(useful+useless)，没有可判定样本时为 null。 */
  usefulness: number | null;
};
type McpStat = { server: string; calls: number; failures: number; tools: string[]; lastUsedAt: string | null };

type Acc = {
  calls: number; activations: number; lastMs: number; period: number; recent30: number; recent90: number;
  useful: number; useless: number; conversations: Set<string>;
};

function decisionsTable(store: InsightsDeps['store']) {
  store.db.exec('CREATE TABLE IF NOT EXISTS skill_decisions(id INTEGER PRIMARY KEY, turnId TEXT NOT NULL, at INTEGER NOT NULL, decision TEXT NOT NULL); CREATE INDEX IF NOT EXISTS skill_decisions_at ON skill_decisions(at)');
}

function toolArgs(block: ToolBlock): Record<string, unknown> {
  return (block.args ?? {}) as Record<string, unknown>;
}

function touch(acc: Acc, ms: number, cutoff: { period: number; d30: number; d90: number }) {
  if (ms > acc.lastMs) acc.lastMs = ms;
  if (ms >= cutoff.period) acc.period += 1;
  if (ms >= cutoff.d30) acc.recent30 += 1;
  if (ms >= cutoff.d90) acc.recent90 += 1;
}

export function createSkillUsageSection(deps: InsightsDeps): SectionHandle {
  return {
    get(query: URLSearchParams) {
      const parsed = Number.parseInt(query.get('days') ?? '', 10);
      const days = Number.isFinite(parsed) ? Math.min(3650, Math.max(1, parsed)) : 30;
      const now = Date.now();
      const cutoff = { period: now - days * DAY_MS, d30: now - 30 * DAY_MS, d90: now - 90 * DAY_MS };
      const skills = new Map<string, Acc>();
      const skillAcc = (name: string) => {
        let acc = skills.get(name);
        if (!acc) {
          acc = { calls: 0, activations: 0, lastMs: 0, period: 0, recent30: 0, recent90: 0, useful: 0, useless: 0, conversations: new Set() };
          skills.set(name, acc);
        }
        return acc;
      };
      const mcp = new Map<string, { calls: number; failures: number; tools: Set<string>; lastMs: number }>();
      const turnConversation = new Map<string, string>();

      for (const conversation of deps.store.listConversations()) {
        for (const turn of deps.store.listTurns(conversation.id)) {
          if (turn.hidden) continue;
          turnConversation.set(turn.id, conversation.id);
          const atMs = Date.parse(turn.endedAt ?? turn.startedAt);
          for (const block of turn.blocks) {
            if (block.kind !== 'tool') continue;
            const ms = Date.parse(block.endedAt ?? block.startedAt) || atMs;
            if (block.name === 'skill_view') {
              const name = toolArgs(block).name;
              if (typeof name !== 'string' || !name) continue;
              const acc = skillAcc(name);
              acc.calls += 1;
              acc.conversations.add(conversation.id);
              touch(acc, ms, cutoff);
              // 一轮被撤销说明结果没被接受；被中止的轮次不下结论。
              if (turn.undone) acc.useless += 1;
              else if (turn.status === 'done') {
                if (block.status === 'done') acc.useful += 1;
                else if (block.status === 'error' || block.status === 'denied') acc.useless += 1;
              } else if (turn.status === 'error' && (block.status === 'error' || block.status === 'denied')) acc.useless += 1;
            } else if (block.name === 'plugin_call') {
              const args = toolArgs(block);
              if (typeof args.plugin !== 'string' || !args.plugin) continue;
              let acc = mcp.get(args.plugin);
              if (!acc) { acc = { calls: 0, failures: 0, tools: new Set(), lastMs: 0 }; mcp.set(args.plugin, acc); }
              acc.calls += 1;
              if (block.status === 'error') acc.failures += 1;
              if (typeof args.tool === 'string' && args.tool) acc.tools.add(args.tool);
              if (ms > acc.lastMs) acc.lastMs = ms;
            }
          }
        }
      }

      decisionsTable(deps.store);
      const rows = deps.store.db.prepare('SELECT at, turnId, decision FROM skill_decisions').all();
      for (const row of rows) {
        let decision: { selected?: { name?: unknown }[]; explicit?: unknown };
        try { decision = JSON.parse(String(row.decision)); } catch { continue; }
        const ms = Number(row.at) || 0;
        const explicit = typeof decision.explicit === 'string' ? decision.explicit : '';
        for (const selected of decision.selected ?? []) {
          if (typeof selected?.name !== 'string' || !selected.name) continue;
          const acc = skillAcc(selected.name);
          if (explicit === selected.name) acc.calls += 1;
          else acc.activations += 1;
          const conversationId = turnConversation.get(String(row.turnId ?? ''));
          if (conversationId) acc.conversations.add(conversationId);
          touch(acc, ms, cutoff);
        }
      }

      const known = new Map(deps.skills().map(skill => [skill.name, skill.source]));
      const list: SkillStat[] = [...skills.entries()].map(([name, acc]) => ({
        name,
        source: known.get(name) ?? '已移除',
        calls: acc.calls,
        activations: acc.activations,
        lastUsedAt: acc.lastMs ? new Date(acc.lastMs).toISOString() : null,
        conversations: acc.conversations.size,
        period: acc.period,
        recent30: acc.recent30,
        recent90: acc.recent90,
        useful: acc.useful,
        useless: acc.useless,
        usefulness: acc.useful + acc.useless > 0 ? +(acc.useful / (acc.useful + acc.useless)).toFixed(2) : null,
      }));
      for (const [name, source] of known) {
        if (!skills.has(name)) list.push({ name, source, calls: 0, activations: 0, lastUsedAt: null, conversations: 0, period: 0, recent30: 0, recent90: 0, useful: 0, useless: 0, usefulness: null });
      }
      list.sort((a, b) => (b.calls + b.activations) - (a.calls + a.activations) || a.name.localeCompare(b.name));
      const unused = list.filter(skill => skill.calls === 0 && skill.activations === 0).map(skill => ({ name: skill.name, source: skill.source }));
      const used = list.filter(skill => skill.calls > 0 || skill.activations > 0);
      const servers: McpStat[] = [...mcp.entries()]
        .map(([server, acc]) => ({ server, calls: acc.calls, failures: acc.failures, tools: [...acc.tools].sort(), lastUsedAt: acc.lastMs ? new Date(acc.lastMs).toISOString() : null }))
        .sort((a, b) => b.calls - a.calls || a.server.localeCompare(b.server));
      return {
        days,
        generatedAt: new Date(now).toISOString(),
        skills: used,
        unused,
        mcp: servers,
        totals: {
          skills: list.length,
          usedSkills: used.length,
          unusedSkills: unused.length,
          mcpCalls: servers.reduce((sum, server) => sum + server.calls, 0),
          mcpFailures: servers.reduce((sum, server) => sum + server.failures, 0),
        },
      };
    },
  };
}
