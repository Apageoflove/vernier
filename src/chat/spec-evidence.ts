/** Resolve requirement identities from the same visible branch as the chat ledger. */
import type { DatabaseSync } from 'node:sqlite';
import { samePath } from '../platform.ts';
import type { Requirement } from './requirements-ledger.ts';

export type RequirementLink = { requirementId: string; requirementRevision: number };
export type SpecEvidence = RequirementLink & {
  projectId: string; itemId: string; taskId: string; itemRevision: number;
  acceptanceState: 'pending' | 'accepted' | 'outdated' | 'unverified';
  runId?: string; checkTaskId?: string; receiptRevision?: number;
};
export type ReadSpecEvidence = (conversationId: string) => SpecEvidence[];

// Both projections must disregard updates made on a discarded branch, including edits of shared ancestors.
export const visibleRequirementRows = `SELECT r.id, r.conversation, r.turn,
  coalesce((SELECT u.item FROM chat_requirement_updates u LEFT JOIN turns source ON source.id=u.turn
    WHERE u.requirement=r.id AND (u.turn IS NULL OR (source.conversation_id=r.conversation
      AND coalesce(json_extract(source.json,'$.hidden'),0)=0)) ORDER BY u.rowid DESC LIMIT 1), r.item) AS item
  FROM chat_requirements r LEFT JOIN turns t ON t.id=r.turn
  WHERE (r.turn IS NULL OR (t.conversation_id=r.conversation AND coalesce(json_extract(t.json,'$.hidden'),0)=0))`;

/** A link may only name a live, user-managed requirement of the registered project. */
export function readSpecRequirement(db: DatabaseSync, projectPath: string, requirementId: string) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chat_requirements'").get()) return null;
  const row = db.prepare(`SELECT v.item, json_extract(c.json,'$.project') AS project
    FROM (${visibleRequirementRows} AND r.id=?) v JOIN conversations c ON c.id=v.conversation
    LEFT JOIN turns t ON t.id=v.turn WHERE coalesce(json_extract(t.json,'$.undone'),0)=0
      AND json_extract(t.json,'$.withdrawnAt') IS NULL`).get(requirementId);
  if (!row || typeof row.project !== 'string' || !samePath(row.project, projectPath)) return null;
  const item = JSON.parse(String(row.item)) as Requirement;
  if (item.id !== requirementId || item.kind || item.status === 'dropped-by-user') return null;
  return { ...item, revision: item.revision ?? 1 };
}
