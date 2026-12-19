import { DatabaseSync } from 'node:sqlite';
import { assertHarnessLocation, inWorkZone, isPlatformAbsolute } from '../platform.ts';
// SQLite task kernel: task rows, append-only events, and transactional state transitions.

export type TaskKind = 'read' | 'small' | 'large';
export type TaskStatus = 'ready' | 'running' | 'paused' | 'finished' | 'unverified';

export interface Task {
  id: string;
  prompt: string;
  kind: TaskKind;
  status: TaskStatus;
  scope: string[];
  regression: string[];
  version: number;
  createdAt: string;
}

export type TaskEvent =
  | { type: 'kickoff'; specHash: string }
  | { type: 'approveKickoff'; specHash: string }
  | { type: 'start'; revision: number }
  | { type: 'revise'; revision: number }
  | {
      type: 'test';
      caseId: string;
      revision: number;
      actor: 'executor' | 'verifier' | 'lead';
      exitCode: number;
      passed: number;
      total: number;
      skipped: number;
      digest: string;
    }
  | { type: 'finish' }
  | { type: 'interrupt'; effect: 'none' | 'uncertain' }
  | { type: 'reconcile' };

interface TaskRow {
  id: string;
  prompt: string;
  kind: TaskKind;
  status: TaskStatus;
  scope_json: string;
  regression_json: string;
  version: number;
  created_at: string;
}

interface EventRow {
  seq: number;
  kind: string;
  payload_json: string;
  created_at: string;
}

const allowedTransitions: Record<TaskStatus, readonly TaskEvent['type'][]> = {
  ready: ['kickoff', 'approveKickoff'],
  running: ['start', 'revise', 'test', 'finish', 'interrupt'],
  paused: ['reconcile'],
  finished: [],
  unverified: ['start', 'revise', 'test', 'finish', 'interrupt'],
};

function assertHash(value: string, field: string): void {
  if (!/^[0-9a-f]{64}$/.test(value)) {
    throw new Error(`${field} must be a 64-character lowercase hex sha256 hash`);
  }
}

function parseJson<T>(value: string, field: string): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    throw new Error(`corrupt ${field} in task store`);
  }
}

export class TaskStore {
  private readonly database: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') assertHarnessLocation(path, 'database path');
    this.database = new DatabaseSync(path);
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS task (
        id TEXT PRIMARY KEY,
        prompt TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        scope_json TEXT NOT NULL,
        regression_json TEXT NOT NULL,
        version INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS task_event (
        task_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (task_id, seq),
        FOREIGN KEY (task_id) REFERENCES task(id)
      );
    `);
  }

  create(input: {
    id: string;
    prompt: string;
    kind: TaskKind;
    scope: string[];
    regression: string[];
  }): Task {
    if (!input.id || !/^[a-zA-Z0-9_.-]+$/.test(input.id)) {
      throw new Error('task id must be non-empty and path-safe');
    }
    if (!input.prompt.trim()) {
      throw new Error('task prompt must be non-empty');
    }
    if (!input.scope.length) {
      throw new Error('task scope must not be empty');
    }
    if (!input.scope.every((path) => isPlatformAbsolute(path) && inWorkZone(path))) {
      throw new Error('task scope must contain only absolute paths outside the protected roots');
    }
    if (new Set(input.scope).size !== input.scope.length) {
      throw new Error('task scope must not contain duplicates');
    }
    if (new Set(input.regression).size !== input.regression.length) {
      throw new Error('task regression list must not contain duplicates');
    }

    this.database.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.database
        .prepare('SELECT id FROM task WHERE id = ?')
        .get(input.id) as Record<string, unknown> | undefined;
      if (existing) {
        throw new Error(`task already exists: ${input.id}`);
      }
      const now = new Date().toISOString();
      this.database
        .prepare(
          `INSERT INTO task (id, prompt, kind, status, scope_json, regression_json, version, created_at)
           VALUES (?, ?, ?, 'ready', ?, ?, 0, ?)`,
        )
        .run(
          input.id,
          input.prompt,
          input.kind,
          JSON.stringify(input.scope),
          JSON.stringify(input.regression),
          now,
        );
      this.database.exec('COMMIT');
      return this.readTask(input.id);
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  get(id: string): Task {
    return this.readTask(id);
  }

  list(): Task[] {
    const rows = this.database
      .prepare('SELECT * FROM task ORDER BY id')
      .all() as unknown as TaskRow[];
    return rows.map((row) => this.mapTask(row));
  }

  events(id: string): TaskEvent[] {
    this.readTask(id);
    const rows = this.database
      .prepare('SELECT seq, kind, payload_json FROM task_event WHERE task_id = ? ORDER BY seq')
      .all(id) as unknown as EventRow[];
    return rows.map((row) => ({
      ...parseJson<Record<string, unknown>>(row.payload_json, 'event payload'),
      type: row.kind,
    })) as TaskEvent[];
  }

  transition(id: string, event: TaskEvent): Task {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const task = this.readTask(id);
      this.validateEvent(task, event);
      const nextStatus = this.nextStatus(task, event);
      this.database
        .prepare(
          `INSERT INTO task_event (task_id, seq, kind, payload_json, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          this.nextSequence(id),
          event.type,
          JSON.stringify(event),
          new Date().toISOString(),
        );
      this.database
        .prepare('UPDATE task SET status = ?, version = ? WHERE id = ?')
        .run(nextStatus, this.nextVersion(task, event), id);
      this.database.exec('COMMIT');
      return { ...task, status: nextStatus, version: this.nextVersion(task, event) };
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  close(): void {
    this.database.close();
  }

  private readTask(id: string): Task {
    const row = this.database.prepare('SELECT * FROM task WHERE id = ?').get(id) as
      | TaskRow
      | undefined;
    if (!row) {
      throw new Error(`task not found: ${id}`);
    }
    return this.mapTask(row);
  }

  private mapTask(row: TaskRow): Task {
    return {
      id: row.id,
      prompt: row.prompt,
      kind: row.kind,
      status: row.status,
      scope: parseJson<string[]>(row.scope_json, 'scope'),
      regression: parseJson<string[]>(row.regression_json, 'regression list'),
      version: row.version,
      createdAt: row.created_at,
    };
  }

  private validateEvent(task: Task, event: TaskEvent): void {
    if (task.status === 'ready' && event.type === 'start') {
      throw new Error(
        task.kind === 'large'
          ? 'start requires an approved kickoff'
          : 'start requires kickoff before execution',
      );
    }
    if (!allowedTransitions[task.status].includes(event.type)) {
      throw new Error(`event ${event.type} is not valid in state ${task.status}`);
    }

    switch (event.type) {
      case 'kickoff':
      case 'approveKickoff':
        assertHash(event.specHash, 'specHash');
        if (task.kind === 'large' && event.type === 'approveKickoff') {
          const pending = this.latestKickoff(task.id);
          if (!pending || pending.specHash !== event.specHash) {
            throw new Error('approveKickoff must match the latest submitted kickoff spec');
          }
        }
        break;
      case 'start':
        if (task.kind === 'large' && !this.hasApprovedKickoff(task.id)) {
          throw new Error('start requires an approved kickoff');
        }
        if (event.revision !== task.version) {
          throw new Error(`start revision ${event.revision} does not match task version ${task.version}`);
        }
        break;
      case 'revise':
        if (event.revision <= task.version) {
          throw new Error(`revise revision ${event.revision} must be greater than ${task.version}`);
        }
        if (!task.regression.length) {
          throw new Error('revision requires a non-empty regression list');
        }
        break;
      case 'test':
        if (event.revision !== task.version) {
          throw new Error(`test revision ${event.revision} does not match current version ${task.version}`);
        }
        if (!event.caseId.trim()) {
          throw new Error('test caseId must be non-empty');
        }
        if (task.kind !== 'read' && !task.regression.includes(event.caseId)) {
          throw new Error(`test case ${event.caseId} is outside task regression list`);
        }
        if (!event.digest || !event.digest.trim()) {
          throw new Error('test evidence digest must be non-empty');
        }
        if (
          event.exitCode !== 0 ||
          event.skipped !== 0 ||
          event.passed < 1 ||
          event.total < 1 ||
          event.passed !== event.total
        ) {
          throw new Error('test evidence must be a green run with zero skips and matching totals');
        }
        break;
      case 'interrupt':
        break;
      case 'finish':
      case 'reconcile':
        break;
    }
  }

  private nextStatus(task: Task, event: TaskEvent): TaskStatus {
    switch (event.type) {
      case 'kickoff':
        return task.kind === 'large' ? 'ready' : 'running';
      case 'approveKickoff':
        return task.kind === 'large' ? 'running' : 'ready';
      case 'start':
        return 'running';
      case 'revise':
        return 'running';
      case 'test':
        return 'running';
      case 'finish':
        return this.canFinish(task) ? 'finished' : 'unverified';
      case 'interrupt':
        return event.effect === 'uncertain' ? 'paused' : task.status;
      case 'reconcile':
        return 'running';
    }
  }

  private canFinish(task: Task): boolean {
    if (task.kind === 'read') {
      return this.events(task.id).some(
        (event) =>
          event.type === 'test' &&
          event.revision === task.version &&
          (event.actor === 'verifier' || event.actor === 'lead') &&
          this.isGreen(event),
      );
    }

    if (!task.regression.length) {
      return false;
    }
    const currentEvidence = this.events(task.id).filter(
      (event): event is Extract<TaskEvent, { type: 'test' }> =>
        event.type === 'test' && event.revision === task.version && this.isGreen(event),
    );
    return task.regression.every((caseId) => {
      const finalEvents = currentEvidence.filter((event) => event.caseId === caseId);
      const hasVerifier = finalEvents.some((event) => event.actor === 'verifier');
      const hasLead = finalEvents.some((event) => event.actor === 'lead');
      return hasVerifier && hasLead;
    });
  }

  private isGreen(event: Extract<TaskEvent, { type: 'test' }>): boolean {
    return (
      event.exitCode === 0 &&
      event.skipped === 0 &&
      event.passed >= 1 &&
      event.total >= 1 &&
      event.passed === event.total
    );
  }

  private nextVersion(task: Task, event: TaskEvent): number {
    return event.type === 'revise' ? event.revision : task.version;
  }

  private latestKickoff(id: string): { type: 'kickoff'; specHash: string } | undefined {
    const events = this.events(id);
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event.type === 'kickoff') return event;
      if (event.type === 'approveKickoff') return undefined;
    }
    return undefined;
  }

  private hasApprovedKickoff(id: string): boolean {
    const events = this.events(id);
    for (let index = events.length - 1; index >= 0; index -= 1) {
      if (events[index].type === 'approveKickoff') return true;
      if (events[index].type === 'kickoff') return false;
    }
    return false;
  }

  private nextSequence(id: string): number {
    const row = this.database
      .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM task_event WHERE task_id = ?')
      .get(id) as { max_seq: number };
    return row.max_seq + 1;
  }
}
