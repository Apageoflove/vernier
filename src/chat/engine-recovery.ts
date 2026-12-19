import { recoverCompaction } from './compaction.ts';
import { replaySession } from './journal.ts';
import { migrateMemorySources } from './memory-runtime.ts';
import type { sessionFiles } from './session-files.ts';
import type { ChatStore, EventBus } from './types.ts';
import type { UsageLedger } from './usage.ts';

export function recoverChatSessions(runtime: string, store: ChatStore, bus: EventBus,
  files: ReturnType<typeof sessionFiles>, usageSteps: UsageLedger) {
  const compact=bus.takeCompactionLog?.(runtime);
  for (const conversation of store.listConversations()) {
    files.reclaim(conversation.id);
    if (migrateMemorySources(runtime, store, conversation)) store.saveConversation(conversation);
    let touched = false;
    const events = compact ? compact.get(conversation.id)??[] : replaySession(runtime, conversation.id);
    for (const event of events) {
      if (event.type !== 'compaction_end' || event.payload.status !== 'success') continue;
      const { compactionId, cacheBeforeStepId, cacheBoundaryStepId } = event.payload;
      usageSteps.cacheBoundary(conversation.id, event.seq, {
        compactionId: typeof compactionId === 'string' ? compactionId : event.event_id,
        cacheBeforeStepId: typeof cacheBeforeStepId === 'string' ? cacheBeforeStepId : null,
        cacheBoundaryStepId: typeof cacheBoundaryStepId === 'string' || cacheBoundaryStepId === null ? cacheBoundaryStepId : undefined,
      });
    }
    usageSteps.recoverCacheBoundaries(conversation.id);
    const last = events.findLast(e => e.type === 'compaction_start' || e.type === 'compaction_end');
    const recovered = recoverCompaction(conversation.id, conversation.compaction, last, bus);
    if (recovered) {
      conversation.compaction = recovered;
      touched = true;
    }
    for (const turn of store.listTurns(conversation.id)) {
      if (turn.status !== 'running') {
        let interrupted = false;
        for (const block of turn.blocks) {
          if (block.kind === 'approval' && block.toolName === 'turn_budget' && block.decision === 'pending') {
            block.decision = 'interrupted'; interrupted = true;
          }
        }
        if (interrupted) store.saveTurn(turn);
        continue;
      }
      turn.status = 'aborted';
      turn.endedAt = new Date().toISOString();
      const inFlight = turn.blocks.filter(block => block.kind === 'tool' && block.status === 'running').map(block => block.kind === 'tool' ? block.name : '');
      if (inFlight.length) {
        turn.outcome = 'unconfirmed';
        turn.blocks.push({ kind: 'notice', id: 'notice:recovered', text: `结果待确认：上次运行在执行 ${[...new Set(inFlight)].join('、')} 时中断，这些操作是否已生效未知。执衡没有自动重跑，请先检查工作区再决定是否继续。` });
      } else turn.blocks.push({ kind: 'notice', id: 'notice:recovered', text: '上次运行被中断' });
      for (const block of turn.blocks) {
        if (block.kind === 'tool' && block.status === 'running') { block.status = 'error'; block.endedAt = turn.endedAt; }
        if (block.kind === 'approval' && block.decision === 'pending') block.decision = 'interrupted';
        // C2: a question left open by the crash can never be answered; record the cancellation rather than
        // leaving it pending forever (the tool result is lost with the process, so the model must re-ask).
        if (block.kind === 'question' && block.answer === undefined) { block.answer = null; block.cancelled = true; }
      }
      store.saveTurn(turn);
      touched = true;
    }
    if (touched || conversation.lastStatus === 'running' || conversation.lastStatus === 'awaiting-approval' || conversation.lastStatus === 'awaiting-answer') {
      store.saveConversation({ ...conversation, lastStatus: 'idle' });
    }
  }
}
