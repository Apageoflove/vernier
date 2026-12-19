/** Preserve the live branch's bounded recovery state alongside each Pi compaction. */
import { isContextOverflow } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import type { AgentSession, SettingsManager } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import type { Requirement } from './requirements-ledger.ts';
import type { TodoItem } from './types.ts';

/** Only the next Pi overflow decision may borrow the auto switch. Pi owns omission and retry limits. */
export function enableHardOverflowRecovery(session: AgentSession, settings: SettingsManager) {
  let borrowed = false;
  return session.subscribe(event => {
    if (borrowed && (event.type === 'compaction_end' || event.type === 'agent_settled' || event.type === 'agent_start' || event.type === 'message_start')) {
      settings.setCompactionEnabled(false);
      borrowed = false;
    }
    if (event.type === 'message_end' && event.message.role === 'assistant' && event.message.stopReason === 'error' &&
        !settings.getCompactionEnabled() && isContextOverflow(event.message)) {
      settings.setCompactionEnabled(true);
      borrowed = true;
    }
  });
}

type SnapshotInput = {
  rules: string;
  goal: {turnId: string; text: string} | null;
  /** Auto includes the anchor in the current user message, never in the cached preamble. */
  visibleGoalAnchor?: string;
  requirements: Requirement[];
  todo: TodoItem[];
  tools: string[];
  background: {id: string; status: string}[];
  includeRequirementText: boolean;
  visibleText?: string[];
  observedMcp: [string, string[]][];
  /**
   * S3 (T10): steers the model has not seen yet. They are pinned into the summary verbatim, so a compaction
   * that lands between a steer and its delivery cannot drop the instruction.
   */
  pendingSteers?: {id: string; text: string}[];
};

export function compactionState({goal, visibleGoalAnchor, requirements, includeRequirementText, visibleText, pendingSteers, ...state}: SnapshotInput) {
  // Keep source IDs even in read mode, which uses context_recall to retrieve historical wording.
  const alreadyInRequest = (text: string) => visibleText?.some(body => body.includes(text));
  const anchored = goal && visibleGoalAnchor && visibleText?.some(body =>
    body.includes(visibleGoalAnchor) && body.includes(goal.text));
  // Keep the exact id on disk and after compaction. Only an outbound copy with
  // both the goal and its id still visible may refer to the message by position.
  const currentGoal = anchored ? {source:'latest user message marked 【Trutina turn · …】'}
    : goal && alreadyInRequest(goal.text) ? {turnId:goal.turnId, source:'user message'} : goal;
  const items = requirements.map(item => ({
    id: item.id,
    status: item.status,
    ...(includeRequirementText ? {turnId:item.turnId, sourceMessageId:item.sourceMessageId, revision:item.revision ?? 1,
      evidence:item.evidence.slice(0, 200),
      ...(item.specEvidence?.length ? {specEvidence:item.specEvidence.slice(0, 3), specEvidenceCount:item.specEvidence.length} : {}),
      ...(alreadyInRequest(item.text) ? {} : {text:item.text.slice(0, 300)})} : {}),
  }));
  return JSON.stringify({
    ...state, goal:currentGoal, requirements: items,
    ...(pendingSteers?.length ? {
      pendingSteers: pendingSteers.map(steer => ({ id: steer.id, text: steer.text.slice(0, 500) })),
      pendingSteersNote: 'The user sent these instructions while this conversation was being summarised. They are still in force and have not been answered: act on them after the summary.',
    } : {}),
    ...(state.tools.includes('grep') && state.tools.includes('read') ? {
      materialRecovery: 'If a source detail is missing, use grep with a literal phrase and one previously read file in the current project from <read-files>, then read that path with offset and a limit of 1 to 32 lines. Use current file contents to revalidate changed material.',
    } : {}),
    audit: 'Use ledger_read for exact requirements. Verify completion with evidence. Completed and withdrawn steps must not be executed again.',
  });
}
