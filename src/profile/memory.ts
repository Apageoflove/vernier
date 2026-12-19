// Local SQLite candidate memory with validation, human confirmation, revocation, and scope filtering.

import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { redact } from '../security/policy.ts';
import { assertHarnessLocation } from '../platform.ts';

export type MemoryScope = 'global' | 'user' | `project:${string}`;

export interface MemoryCandidateInput {
  key: string;
  value: string;
  scope: MemoryScope;
  source: string;
  observedAt: string;
  explicitUserConfirmation: false;
}

export interface MemoryCandidate extends MemoryCandidateInput {
  id: string;
  state: 'candidate' | 'conflict' | 'confirmed' | 'superseded';
}

export interface MemoryRecord extends Omit<MemoryCandidateInput, 'explicitUserConfirmation'> {
  id: string;
  explicitUserConfirmation: true;
  confirmedAt: string;
  confirmedBy: string;
}

export interface MemoryState {
  id: string;
  state: 'candidate' | 'conflict' | 'confirmed' | 'superseded';
}

export interface MemoryConflict {
  id: string;
  state: 'conflict';
  confirmedValue: string;
  candidateValue: string;
}

const maxTextLength = 2_000;
const sensitiveValuePattern = /\b(?:api[_-]?key|password|secret|token)\b\s*(?:[:=]\s*\S|\s+\S)|\bsk-(?:live|test)-\w+|\b[\w.+-]+@[\w-]+\.[A-Za-z]{2,}\b/i;
const sensitiveKeyPattern = /^(?:name|real[_-]?name|username|user[_-]?id|employer|company|organization|org|phone|mobile|address|birthday|birth[_-]?date|id[_-]?number|passport|credential|credentials)$/i;
const personalValuePattern = /(?:姓名|身份证|护照号|手机号|出生日期)/;

/** Manage structured preference candidates in a local SQLite database. */
export class MemoryStore {
  private readonly database: DatabaseSync;

  constructor(path: string) {
    if (typeof path !== 'string' || !path.trim()) throw new Error('memory database path is required');
    if (path !== ':memory:') assertHarnessLocation(path, 'memory database path');
    this.database = new DatabaseSync(path);
    this.database.exec(`CREATE TABLE IF NOT EXISTS memory (
      id TEXT PRIMARY KEY,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      scope TEXT NOT NULL,
      source TEXT NOT NULL,
      observedAt TEXT NOT NULL,
      explicitUserConfirmation INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL,
      confirmedAt TEXT,
      confirmedBy TEXT
    ); CREATE INDEX IF NOT EXISTS memory_scope_key ON memory(scope, key);`);
  }

  /** Validate and store a single preference candidate. */
  propose(input: MemoryCandidateInput): string {
    return this.proposeMany([input])[0];
  }

  /** Persist a batch atomically after validating every candidate. */
  proposeMany(inputs: readonly MemoryCandidateInput[]): string[] {
    const candidates = inputs.map(validateCandidate);
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const ids = candidates.map((candidate) => this.storeCandidate(candidate));
      this.database.exec('COMMIT');
      return ids;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  /** Upsert on the active transaction, keeping the oldest recorded provenance. */
  private storeCandidate(candidate: MemoryCandidateInput): string {
    const duplicate = this.database
      .prepare('SELECT id FROM memory WHERE scope=? AND key=? AND value=?')
      .get(candidate.scope, candidate.key, candidate.value) as { id: string } | undefined;
    if (duplicate) {
      const current = this.database
        .prepare('SELECT source, observedAt FROM memory WHERE id=?')
        .get(duplicate.id) as { source: string; observedAt: string } | undefined;
      if (!current || current.observedAt > candidate.observedAt) {
        this.database
          .prepare('UPDATE memory SET source=?, observedAt=? WHERE id=?')
          .run(candidate.source, candidate.observedAt, duplicate.id);
      }
      return duplicate.id;
    }

    const id = stableId(candidate);
    const confirmed = this.database
      .prepare('SELECT value FROM memory WHERE scope=? AND key=? AND state=\'confirmed\'')
      .get(candidate.scope, candidate.key) as { value: string } | undefined;
    const state = confirmed && confirmed.value !== candidate.value ? 'conflict' : 'candidate';
    this.database
      .prepare('INSERT OR IGNORE INTO memory (id,key,value,scope,source,observedAt,explicitUserConfirmation,state,confirmedAt,confirmedBy) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(id, candidate.key, candidate.value, candidate.scope, candidate.source, candidate.observedAt, 0, state, null, null);
    return id;
  }

  /** Confirm one candidate after human review and preserve its original observation metadata. */
  confirm(id: string, confirmedBy: string, confirmedAt: string): MemoryRecord {
    assertId(id);
    assertActor(confirmedBy);
    const normalizedConfirmedAt = assertDate(confirmedAt, 'confirmedAt');
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const row = this.row(id);
      if (!row) throw new Error(`memory candidate not found: ${id}`);
      if (row.state === 'confirmed') throw new Error(`memory is already confirmed: ${id}`);
      this.database
        .prepare("UPDATE memory SET state='superseded' WHERE scope=? AND key=? AND state='confirmed'")
        .run(row.scope, row.key);
      this.database
        .prepare("UPDATE memory SET state='confirmed', explicitUserConfirmation=1, confirmedAt=?, confirmedBy=? WHERE id=?")
        .run(normalizedConfirmedAt, confirmedBy, id);
      this.database.exec('COMMIT');
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
    const confirmedRow = this.row(id);
    if (!confirmedRow) throw new Error('confirm did not persist the selected memory');
    return this.record(confirmedRow);
  }

  /** Return candidate or conflict state for one memory id. */
  conflict(id: string): MemoryCandidate | MemoryConflict | MemoryState {
    assertId(id);
    const row = this.row(id);
    if (!row) throw new Error(`memory candidate not found: ${id}`);
    if (row.state === 'conflict') {
      const confirmed = this.database
        .prepare("SELECT value FROM memory WHERE scope=? AND key=? AND state='confirmed'")
        .get(row.scope, row.key) as { value: string } | undefined;
      return {
        id,
        state: 'conflict',
        confirmedValue: confirmed?.value ?? '',
        candidateValue: row.value,
      };
    }
    return { id, state: row.state as MemoryState['state'] };
 }

  /** List only confirmed memories for global, user, and one optional project scope. */
  forScope(scope: MemoryScope): MemoryRecord[] {
    validateScope(scope);
    const project = scope.startsWith('project:') ? scope : null;
    const scopeFilter = scope === 'global'
      ? "scope='global'"
      : project
        ? "(scope IN ('global','user') OR scope=?)"
        : "(scope IN ('global','user'))";
    const values = project ? ['confirmed', project] : ['confirmed'];
    const rows = this.database
      .prepare("SELECT * FROM memory WHERE state=? AND " + scopeFilter + " ORDER BY scope,key")
      .all(...values) as unknown as MemoryRow[];
    return rows.map((row) => this.record(row));
  }

  /** List all confirmed records without exposing unreviewed candidates. */
  confirmed(): MemoryRecord[] {
    return (this.database.prepare("SELECT * FROM memory WHERE state='confirmed' ORDER BY scope,key").all() as unknown as MemoryRow[])
      .map((row) => this.record(row));
  }

  /** Remove one confirmed memory after an explicit human revocation request. */
  revoke(id: string): boolean {
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) return false;
    return this.database.prepare("DELETE FROM memory WHERE id=? AND state='confirmed'").run(id).changes > 0;
  }

  /** Close the underlying SQLite connection. */
  close(): void {
    this.database.close();
  }

  private row(id: string): MemoryRow | undefined {
    return this.database.prepare('SELECT * FROM memory WHERE id=?').get(id) as MemoryRow | undefined;
  }

  private record(row: MemoryRow): MemoryRecord {
    if (!row.confirmedAt || !row.confirmedBy) throw new Error('confirmed memory lacks confirmation metadata');
    const record: MemoryRecord = {
      id: row.id,
      key: row.key,
      value: row.value,
      scope: row.scope as MemoryScope,
      source: row.source,
      observedAt: row.observedAt,
      explicitUserConfirmation: true,
      confirmedAt: row.confirmedAt,
      confirmedBy: row.confirmedBy,
    };
    return record;
  }
}

interface MemoryRow {
  id: string;
  key: string;
  value: string;
  scope: string;
  source: string;
  observedAt: string;
  explicitUserConfirmation: number;
  state: string;
  confirmedAt: string | null;
  confirmedBy: string | null;
}

/** Compute a deterministic id so reopening and retrying does not duplicate facts. */
function stableId(candidate: Omit<MemoryCandidateInput, 'explicitUserConfirmation'>): string {
  return createHash('sha256').update([candidate.scope, candidate.key, candidate.value, candidate.source, candidate.observedAt].join('\0'), 'utf8').digest('hex');
}

/** Validate the full candidate schema and reject sensitive or personal identity material. */
function validateCandidate(input: MemoryCandidateInput): MemoryCandidateInput {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('candidate must be an object');
  const required = ['key', 'value', 'scope', 'source', 'observedAt', 'explicitUserConfirmation'];
  for (const field of required) {
    if (!Object.hasOwn(input, field)) throw new Error(`candidate field is required: ${field}`);
  }
  const textFields = ['key', 'value', 'scope', 'source', 'observedAt'] as const;
  for (const field of textFields) {
    if (typeof input[field] !== 'string') throw new Error(`candidate ${field} must be a string`);
  }
  if (input.explicitUserConfirmation !== false) {
    throw new Error('candidate must enter with explicitUserConfirmation false; use confirm for human approval');
  }
  assertText(input.key, 'key', 1, 100);
  assertText(input.value, 'value', 1, maxTextLength);
  assertText(input.source, 'source', 1, 200);
  if (redact(input.source) !== input.source || sensitiveValuePattern.test(input.source)) {
    throw new Error('source contains sensitive information');
  }
  input = { ...input, observedAt: assertDate(input.observedAt, 'observedAt') };
  validateScope(input.scope);
  if (redact(input.value) !== input.value || sensitiveValuePattern.test(input.value)) {
    throw new Error('candidate value contains sensitive information');
  }
  if (sensitiveKeyPattern.test(input.key) || personalValuePattern.test(input.key) || personalValuePattern.test(input.value)) {
    throw new Error('candidate key or value contains personal identity information');
  }
  if (/[\r\u0000]/.test(input.value) || input.value.trim() !== input.value || input.key.trim() !== input.key) {
    throw new Error('candidate text must be trimmed and single-line');
  }
  return { ...input };
}

/** Validate global, user, or project:<path-safe identifier> scope values. */
function validateScope(scope: string): asserts scope is MemoryScope {
  if (scope !== 'global' && scope !== 'user' && !(scope.startsWith('project:') && scope.length > 8 && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(scope.slice(8)))) {
    throw new Error('memory scope must be global, user, or project:<identifier>');
  }
}

/** Validate non-sensitive actor and source text before persistence. */
function assertActor(value: string): void {
  assertText(value, 'confirmedBy', 1, 100);
  if (redact(value) !== value || sensitiveValuePattern.test(value)) {
    throw new Error('confirmedBy contains sensitive information');
  }
}

/** Validate non-empty bounded text fields. */
function assertText(value: string, field: string, minimum: number, maximum: number): void {
  if (value.length < minimum || value.length > maximum) throw new Error(`${field} length must be ${minimum}-${maximum}`);
}

/** Validate an ISO-8601 UTC timestamp that actually exists on the calendar. */
function assertDate(value: string, field: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/.test(value)) throw new Error(`${field} must be an ISO-8601 UTC timestamp`);
  const timestamp = Date.parse(value);
  const normalized = new Date(timestamp).toISOString();
  const withoutFraction = normalized.slice(0, 19) + 'Z';
  if (!Number.isFinite(timestamp) || (normalized !== value && withoutFraction !== value && normalized.slice(0, value.length) !== value)) {
    throw new Error(`${field} is not a valid calendar date`);
  }
  return new Date(timestamp).toISOString();
}

/** Validate a sha256 id before querying SQLite. */
function assertId(id: string): void {
  if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw new Error('memory id must be a lowercase sha256 hash');
}

