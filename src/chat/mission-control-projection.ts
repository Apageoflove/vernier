/** Project host-owned turn state into scoped snapshots and resumable, per-turn replacements. */
import { createHash, randomUUID } from 'node:crypto';
import type { ChatEvent, Conversation, Turn } from './types.ts';
import type { MissionAccess, MissionCard, MissionOptions } from './mission-control.ts';

export type MissionScope = { scope: 'all' | 'session' | 'project'; conversationId?: string; projectId?: string };
export type MissionCursor = { generation: string; watermark: number; scope: string };
type Cards = (access: MissionAccess, owner: Conversation, turn: Turn) => MissionCard[];

/** Event contents may be stale or private. Use only the public event's address to reread the host. */
function changedTurn(event: ChatEvent): { conversationId: string; turnId: string } | null {
  if (event.type === 'turn') return { conversationId: event.turn.conversationId, turnId: event.turn.id };
  if (event.type === 'block' && ['approval', 'question', 'tool', 'subagent', 'error'].includes(event.block.kind)) return event;
  if ('conversationId' in event && 'payload' in event && 'turnId' in event.payload
    && (event.type.startsWith('steer_') || event.type === 'tool_slow' || event.type === 'tool_skipped')) {
    return { conversationId: event.conversationId, turnId: String(event.payload.turnId) };
  }
  if (event.type === 'automation_changed' && 'conversationId' in event && typeof event.conversationId === 'string'
    && 'turnId' in event && typeof event.turnId === 'string') return { conversationId: event.conversationId, turnId: event.turnId };
  return null;
}

/** Resolve each turn with an allowlist of display fields, independent of transcript or engine event payloads. */
function projectRow(owner: Conversation, turn: Turn, projectId: string | null, cards: MissionCard[], queuedSteers: number) {
  const approvals = turn.blocks.flatMap(block => block.kind === 'approval' && block.decision === 'pending'
    ? [{ id: block.approvalId, name: block.toolName, summary: block.summary }] : []);
  const questions = turn.blocks.flatMap(block => block.kind === 'question' && block.answer === undefined
    ? [{ id: block.questionId, question: block.question }] : []);
  const tools = turn.blocks.flatMap(block => block.kind === 'tool' && block.status === 'running' ? [{ id: block.id, name: block.name }] : []);
  const waiting = turn.status === 'running' && !!(approvals.length || questions.length);
  return { id: turn.id, conversationId: owner.id, turnId: turn.id, title: owner.title, projectId,
    state: waiting ? 'waiting' : turn.status === 'done' ? 'completed' : turn.status === 'error' ? 'failed' : turn.status,
    updatedAt: Date.parse(turn.endedAt ?? turn.startedAt), waiting, operatorPause: turn.operatorPause ?? null,
    approvals, questions, tools, inFlightTools: tools.length, queuedSteers, controls: cards };
}
export type MissionRow = ReturnType<typeof projectRow>;

/** An expired, foreign or out-of-scope cursor always rebuilds from current authorized state. */
export function createMissionProjection({ store, engine, bus, projectIdFor }: MissionOptions, turnCards: Cards) {
  const principals = new WeakMap<MissionAccess, string>();
  return function project(access: MissionAccess, scope: MissionScope, since?: MissionCursor) {
    let principal = principals.get(access);
    if (!principal) { principal = randomUUID(); principals.set(access, principal); }
    const anchor = scope.conversationId ? store.getConversation(scope.conversationId) : null;
    const projectId = scope.scope !== 'project' ? null : anchor && access(anchor) ? projectIdFor(anchor) : scope.projectId ?? null;
    const stamp = createHash('sha256').update(JSON.stringify([principal, scope.scope, scope.conversationId, projectId])).digest('hex');
    const cursor: MissionCursor = { generation: bus.generation, watermark: bus.lastSeq, scope: stamp };
    const usable = since && since.scope === stamp && since.generation === cursor.generation && Number.isSafeInteger(since.watermark)
      && since.watermark >= bus.replayFloor && since.watermark <= cursor.watermark;
    const events = usable ? bus.since(since.watermark).filter(event => event.visibility !== 'private') : [];
    let rebuild = !usable;
    const changed = new Map<string, Set<string>>();
    for (const event of events) {
      // A move, deletion or branch switch can remove a previously visible row. Never send an unowned tombstone.
      if (event.type === 'conversation_deleted' || event.type === 'conversation') { rebuild = true; break; }
      const address = changedTurn(event);
      if (!address) continue;
      const turns = changed.get(address.conversationId) ?? new Set<string>();
      turns.add(address.turnId);
      changed.set(address.conversationId, turns);
    }
    function read(full: boolean): MissionRow[] | null {
      const owners = full ? scope.scope === 'session' ? [anchor] : store.listConversations()
        : [...changed.keys()].map(id => store.getConversation(id));
      const rows: MissionRow[] = [];
      for (const owner of owners) {
        if (!owner || !access(owner) || (scope.scope === 'session' && owner.id !== scope.conversationId)) continue;
        const linked = projectIdFor(owner);
        if (scope.scope === 'project' && (!projectId || projectId !== linked)) continue;
        const { turns } = engine.getConversation(owner.id);
        const visible = turns.filter(turn => !turn.hidden);
        const ids = full ? null : changed.get(owner.id);
        if (ids && [...ids].some(id => !visible.some(turn => turn.id === id))) return null;
        const last = visible.at(-1);
        const queue = last?.status === 'running' ? engine.steerQueue?.(owner.id) ?? [] : [];
        for (const turn of visible) {
          if (ids && !ids.has(turn.id)) continue;
          const cards = turn === last ? turnCards(access, owner, turn) : [];
          const queued = queue.filter(item => item.turnId === turn.id && (item.status === 'queued' || item.status === 'requeued')).length;
          rows.push(projectRow(owner, turn, linked, cards, queued));
        }
      }
      return rows;
    }
    let rows = read(rebuild);
    if (rows === null) { rebuild = true; rows = read(true)!; }
    return { kind: rebuild ? 'snapshot' as const : 'delta' as const, cursor, rows };
  };
}
