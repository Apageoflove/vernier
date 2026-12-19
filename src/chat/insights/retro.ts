/** "我的执衡" 失败复盘分区：监听总线事件，把红灯（轮次出错、检查未通过、复核拒绝）规则化抽取成「结论 | 坑 | 下次」条目。 */
import { createHash, randomUUID } from 'node:crypto';
import { redact } from '../../security/policy.ts';
import { isCheckCommand } from '../discipline.ts';
import { scanForStructure, scanForThreats } from '../memory.ts';
import { createMemoryPolicy, type MemoryScope } from '../memory-policy.ts';
import { memoryHost } from '../memory-host.ts';
import type { ChatEvent, Turn, TurnBlock } from '../types.ts';
import type { InsightsDeps, SectionHandle } from './index.ts';

const MAX_ENTRIES = 500;
const DEDUP_WINDOW_MS = 10 * 60_000;
const SHELL_TOOLS = new Set(['powershell', 'bash']);

export type RetroKind = 'turn_error' | 'check_failure' | 'review_rejected' | 'output_limit';
export type RetroEntry = {
  id: string; at: string; kind: RetroKind; fingerprint: string;
  conversationId: string; turnId: string | null;
  conclusion: string; pit: string; next: string;
  edited: boolean; promoted: boolean; memoryId: string | null;
};

const NEXT: Record<RetroKind, string> = {
  output_limit: '核对输出档位与剩余额度。先在离线样例重现截断，再按原任务分段，并核对衔接处和最后一段。',
  turn_error: '下次：先用最小输入复现同一错误再动手；若是上下文过长或模型限流，先压缩上下文或换可用模型重试。',
  check_failure: '下次：改完先重跑同一条检查命令，全部通过再声明完成；失败时先读第一个失败用例的输出，定位根因而不是反复重跑。',
  review_rejected: '下次：按复核意见逐条修改后重新提交复核；对判定有异议时在会话里说明理由并给出反证。',
};

function table(deps: InsightsDeps) {
  deps.store.db.exec(`CREATE TABLE IF NOT EXISTS retro_entries(
    id TEXT PRIMARY KEY, at TEXT NOT NULL, kind TEXT NOT NULL, fingerprint TEXT NOT NULL,
    conversationId TEXT NOT NULL, turnId TEXT,
    conclusion TEXT NOT NULL, pit TEXT NOT NULL, next TEXT NOT NULL,
    edited INTEGER NOT NULL DEFAULT 0, promoted INTEGER NOT NULL DEFAULT 0, memoryId TEXT);
    CREATE INDEX IF NOT EXISTS retro_entries_at ON retro_entries(at)`);
}

const clip = (text: string, limit: number) => {
  const one = redact(text).replace(/\s+/g, ' ').trim();
  return one.length > limit ? one.slice(0, limit - 1) + '…' : one;
};
/** 指纹对数字不敏感，同一错误换参数重犯仍算同一条。 */
const fingerprintOf = (...parts: string[]) =>
  createHash('sha256').update(parts.map(part => part.toLowerCase().replace(/\d+/g, '#')).join('')).digest('hex').slice(0, 24);

type Draft = { kind: RetroKind; fingerprint: string; turnId: string | null; conclusion: string; pit: string };

const FAILURE_HINT = /^(?:not ok\b|FAILED\b|FAIL\b)|error TS\d+|Traceback \(most recent call last\)|(^|\s)# fail [1-9]|\b[1-9]\d* (?:failed|failing)\b/i;
const NODE_TEST_NAME = /^not ok \d+\s*-?\s*(.+)$/;
const PYTEST_NAME = /^FAILED (\S+)/;

function checkEvidence(result: string): string {
  const lines = result.split(/\r?\n/);
  const names: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    const node = NODE_TEST_NAME.exec(trimmed)?.[1];
    const pytest = PYTEST_NAME.exec(trimmed)?.[1];
    const name = (node ?? pytest ?? '').trim();
    if (name && !names.includes(name)) names.push(name);
    if (names.length >= 5) break;
  }
  const hints = lines.map(line => line.trim()).filter(line => FAILURE_HINT.test(line)).slice(0, 4);
  const exit = /Command exited with code (\d+)/.exec(result)?.[1];
  const parts: string[] = [];
  if (names.length) parts.push(`失败用例：${names.join('；')}`);
  if (hints.length) parts.push(hints.join('；'));
  if (exit) parts.push(`退出码 ${exit}`);
  if (!parts.length) parts.push(clip(lines.filter(Boolean).pop() ?? '没有输出', 200));
  return clip(parts.join('。'), 400);
}

function turnDrafts(turn: Turn): Draft[] {
  const drafts: Draft[] = [];
  const tools = turn.blocks.filter((block): block is Extract<TurnBlock, { kind: 'tool' }> => block.kind === 'tool');
  if (turn.status==='incomplete' && turn.textPoint && turn.blocks.some(b=>b.id==='notice:truncated-output')) {
    // Never copy a user's prompt, a code suffix or private reasoning into a proposal.
    const empty=turn.textPoint.chars===0;
    drafts.push({kind:'output_limit',turnId:turn.id,fingerprint:fingerprintOf('output_limit',empty?'empty':'partial'),
      conclusion:empty?'达到输出上限，未返回正文':'正文中途达到输出上限',
      pit:empty?'推理可能已占用本次输出额度':'已保留部分正文，尚未验证完整性'});
  }
  if (turn.status === 'error') {
    const lastError = turn.blocks.findLast(block => block.kind === 'error');
    const failed = tools.findLast(block => block.status === 'error');
    const conclusion = lastError?.message.trim() ? clip(lastError.message, 120) : '本轮以错误状态结束';
    drafts.push({
      kind: 'turn_error', turnId: turn.id,
      fingerprint: fingerprintOf('turn_error', conclusion),
      conclusion,
      pit: failed ? clip(`工具 ${failed.name} 失败：${failed.result.split(/\r?\n/).find(Boolean) ?? ''}`, 300) : '模型请求或执行中断，没有完成答复',
    });
  }
  const changed = turn.blocks.flatMap(block => block.kind === 'change' && !block.change.reverted ? [block.change.path] : []);
  for (const block of tools) {
    if (!SHELL_TOOLS.has(block.name) || (block.status !== 'done' && block.status !== 'error')) continue;
    const command = typeof (block.args as { command?: unknown } | null)?.command === 'string' ? String((block.args as { command: string }).command) : '';
    if (!command || !isCheckCommand(command, changed)) continue;
    const failed = block.status === 'error' || FAILURE_HINT.test(block.result);
    if (!failed) continue;
    drafts.push({
      kind: 'check_failure', turnId: turn.id,
      fingerprint: fingerprintOf('check_failure', command),
      conclusion: `检查未通过：${clip(command, 80)}`,
      pit: checkEvidence(block.result),
    });
  }
  for (const block of turn.blocks) {
    if (block.kind !== 'subagent') continue;
    const draft = subagentDraft(block, turn.id);
    if (draft) drafts.push(draft);
  }
  return drafts;
}

function subagentDraft(block: Extract<TurnBlock, { kind: 'subagent' }>, turnId: string | null): Draft | null {
  const rejected = block.status === 'failed' || (block.status === 'completed' && (block.verdict === 'FAIL' || block.verdict === 'ISSUES'));
  if (!rejected) return null;
  return {
    kind: 'review_rejected', turnId,
    fingerprint: fingerprintOf('review_rejected', block.id),
    conclusion: block.status === 'failed'
      ? `子代理运行失败：${block.agentType}（${clip(block.description, 60)}）`
      : `复核未通过：${block.agentType} 判定 ${block.verdict}`,
    pit: clip(block.summary || '没有给出结论', 300),
  };
}

/** 记忆提案要过结构扫描：去掉 Markdown 标题、分隔线和行首角色标记。 */
function sanitizeForMemory(text: string): string {
  return text.split(/\r?\n/).map(line => line
    .replace(/^-{3,}\s*$/, '')
    .replace(/^[ \t]*#{1,6}[ \t]*/, '')
    .replace(/^([ \t]*)(system|assistant|developer|user|tool)([ \t]*[:：])/i, '$1[$2]$3'))
    .join('；').replace(/；{2,}/g, '；').trim();
}

export function createRetroSection(deps: InsightsDeps): SectionHandle {
  table(deps);
  const db = deps.store.db;
  const findDup = db.prepare('SELECT id, turnId, at FROM retro_entries WHERE conversationId = ? AND fingerprint = ? ORDER BY at DESC LIMIT 1');
  const insert = db.prepare('INSERT INTO retro_entries(id, at, kind, fingerprint, conversationId, turnId, conclusion, pit, next) VALUES(?,?,?,?,?,?,?,?,?)');

  function record(conversationId: string, drafts: Draft[], atMs = Date.now()) {
    let added = 0;
    for (const draft of drafts) {
      const existing = findDup.get(conversationId, draft.fingerprint) as { id: string; turnId: string | null; at: string } | undefined;
      if (existing && ((draft.turnId && existing.turnId === draft.turnId) || atMs - Date.parse(existing.at) < DEDUP_WINDOW_MS)) continue;
      insert.run(randomUUID(), new Date(atMs).toISOString(), draft.kind, draft.fingerprint, conversationId, draft.turnId,
        clip(draft.conclusion, 300), clip(draft.pit, 500), NEXT[draft.kind]);
      added += 1;
    }
    if (added) {
      db.prepare(`DELETE FROM retro_entries WHERE id NOT IN (SELECT id FROM retro_entries ORDER BY at DESC, rowid DESC LIMIT ${MAX_ENTRIES})`).run();
    }
    return added;
  }

  let unsubscribe: (() => void) | null = null;
  const onEvent = (event: ChatEvent) => {
    try {
      if (event.type === 'turn') {
        const turn = event.turn;
        if (!turn.endedAt || turn.hidden) return;
        record(turn.conversationId, turnDrafts(turn), Date.parse(turn.endedAt) || Date.now());
      } else if (event.type === 'block' && event.block.kind === 'subagent') {
        // 监督子运行的结算可能晚于轮次结束，单独补记。
        const draft = subagentDraft(event.block, event.turnId);
        if (draft) record(event.conversationId, [draft], Date.now());
      }
    } catch { /* 复盘记录失败不能影响引擎事件分发 */ }
  };

  const notFound = () => Object.assign(new Error('找不到这条复盘'), { status: 404 });
  const getEntry = (id: unknown): RetroEntry => {
    if (typeof id !== 'string' || !id) throw Object.assign(new Error('缺少复盘 id'), { status: 400 });
    const row = db.prepare('SELECT * FROM retro_entries WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!row) throw notFound();
    return rowOf(row);
  };
  const rowOf = (row: Record<string, unknown>): RetroEntry => ({
    id: String(row.id), at: String(row.at), kind: String(row.kind) as RetroKind, fingerprint: String(row.fingerprint),
    conversationId: String(row.conversationId), turnId: row.turnId === null ? null : String(row.turnId),
    conclusion: String(row.conclusion), pit: String(row.pit), next: String(row.next),
    edited: row.edited === 1, promoted: row.promoted === 1, memoryId: row.memoryId === null ? null : String(row.memoryId),
  });

  return {
    start() {
      if (!unsubscribe) unsubscribe = deps.bus.subscribe(onEvent);
    },
    close() {
      unsubscribe?.();
      unsubscribe = null;
    },
    get(query: URLSearchParams) {
      const filter = query.get('filter') ?? 'all';
      const where = filter === 'open' ? 'WHERE promoted = 0' : filter === 'promoted' ? 'WHERE promoted = 1' : '';
      const rows = db.prepare(`SELECT * FROM retro_entries ${where} ORDER BY at DESC LIMIT ${MAX_ENTRIES}`).all() as Record<string, unknown>[];
      const titles = new Map<string, string>();
      const entries = rows.map(row => {
        const entry = rowOf(row);
        if (!titles.has(entry.conversationId)) titles.set(entry.conversationId, deps.store.getConversation(entry.conversationId)?.title ?? '（会话已删除）');
        return { ...entry, conversationTitle: titles.get(entry.conversationId) };
      });
      const total = (db.prepare('SELECT COUNT(*) AS n FROM retro_entries').get() as { n: number }).n;
      const promoted = (db.prepare('SELECT COUNT(*) AS n FROM retro_entries WHERE promoted = 1').get() as { n: number }).n;
      // Group only the visible slice in one conversation. A recurring issue warrants review, never automatic publication.
      const groups = new Map<string,Set<string>>();
      for (const row of entries) {
        if (!row.turnId || row.promoted) continue;
        const key=JSON.stringify([row.conversationId,row.kind,row.fingerprint]);
        const ids=groups.get(key)??new Set<string>();
        ids.add(row.turnId);
        groups.set(key,ids);
      }
      const patterns=entries.flatMap(row=>{
        if (row.promoted || !row.turnId) return [];
        const key=JSON.stringify([row.conversationId,row.kind,row.fingerprint]);
        const ids=groups.get(key);
        if (!ids || ids.size<2) return [];
        groups.delete(key);
        return [{entryId:row.id,turns:[...ids],proposal:row.next}];
      });
      return { entries, patterns, counts: { total, open: total - promoted, promoted } };
    },
    async post(action: string, body: Record<string, unknown>) {
      if (action === 'edit') {
        const entry = getEntry(body.id);
        const fields = (['conclusion', 'pit', 'next'] as const).map(key => {
          const value = body[key];
          if (value === undefined) return [key, entry[key]] as const;
          if (typeof value !== 'string' || !value.trim() || value.length > 2000) throw Object.assign(new Error(`${key} 必须是 2000 字以内的非空文本`), { status: 400 });
          return [key, value.trim()] as const;
        });
        db.prepare('UPDATE retro_entries SET conclusion = ?, pit = ?, next = ?, edited = 1 WHERE id = ?')
          .run(fields[0][1], fields[1][1], fields[2][1], entry.id);
        return getEntry(entry.id);
      }
      if (action === 'delete') {
        const entry = getEntry(body.id);
        db.prepare('DELETE FROM retro_entries WHERE id = ?').run(entry.id);
        return { ok: true };
      }
      if (action === 'promote') {
        const entry = getEntry(body.id);
        if (entry.promoted) return entry;
        const conversation = deps.store.getConversation(entry.conversationId);
        if (!conversation) throw Object.assign(new Error('源会话已删除，不能转记忆'), { status: 409 });
        if (!deps.settings().learning.memory) throw Object.assign(new Error('记忆学习已停用，请在设置里开启后再转记忆'), { status: 409 });
        const host = memoryHost(conversation, 'edit', deps.store);
        if (!host || host.readOnly) throw Object.assign(new Error('这个会话不能接收记忆提案'), { status: 409 });
        const scope: MemoryScope = host.projectId ? `project:${host.projectId}` : `bot:${host.agentId}`;
        const text = sanitizeForMemory(redact(`复盘（${entry.at.slice(0, 10)}）：结论：${entry.conclusion}。坑：${entry.pit}。下次：${entry.next}`));
        if (scanForThreats(text) || scanForStructure(text)) throw Object.assign(new Error('复盘内容包含受限结构，请先编辑再转记忆'), { status: 400 });
        const result = await createMemoryPolicy(deps.runtime).submit(host, {
          scope, type: 'lesson', text, source_kind: 'observed', source_events: [entry.turnId ?? entry.id],
        }, { requireReview: true, idempotencyKey: `retro:${entry.id}` });
        db.prepare('UPDATE retro_entries SET promoted = 1, memoryId = ? WHERE id = ?').run(result.id, entry.id);
        return { ...getEntry(entry.id), memoryStatus: result.status };
      }
      throw Object.assign(new Error('没有这个动作'), { status: 404 });
    },
  };
}
