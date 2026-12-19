import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { supervisorWriteGuard } from '../../src/chat/supervisor-scope.ts';
import { tmpRoot } from '../helpers/platform.ts';
import {
  supervisorLedger, SUPERVISOR_TRANSCRIPT_LIMITS,
  type SupervisorAllocation, type SupervisorChildIdentity, type SupervisorOwner, type SupervisorSettlement,
} from '../../src/chat/supervisor-ledger.ts';

const owner: SupervisorOwner = { kind: 'owner', conversationId: 'conversation', projectId: 'project', rootRunId: 'root' };
const done: SupervisorSettlement = { outcome: 'succeeded', actualTokens: 2, actualCostMicros: 1, result: 'verified' };
const message = { sender: 'worker', model: 'mock/model', body: 'progress' };

function request(requestId: string): SupervisorAllocation {
  return { requestId, task: 'Check the result', context: 'Use the supplied fixture', baseline: 'baseline-a', model: 'mock/model',
    tier: 'standard', role: 'review', reservedTokens: 10, reservedCostMicros: 5, allowedPaths: ['src/b.ts', 'src/a.ts'] };
}

function identity(runId: string): SupervisorChildIdentity {
  return { ...owner, kind: 'child', runId };
}

test('allocates the last slot atomically and resolves normalized replay across connections', () => {
  const directory = mkdtempSync(join(tmpdir(), 'supervisor-slots-'));
  try {
    const path = join(directory, 'chat.sqlite');
    using db = new DatabaseSync(path);
    using competingDb = new DatabaseSync(path, { timeout: 0 });
    const ledger = supervisorLedger(db);
    const competing = supervisorLedger(competingDb);
    const root = ledger.openRoot(owner, { tokenBudget: 100 });
    assert.deepEqual([root.rootRunId, root.runId, root.parentRunId, root.depth, root.maxChildren], ['root', 'root', null, 0, 4]);
    assert.deepEqual(competing.openRoot(owner, { maxChildren: 4, tokenBudget: 100 }), root);
    assert.throws(() => ledger.openRoot(owner, { tokenBudget: 99 }), /root replay mismatch/);
    assert.throws(() => ledger.openRoot({ ...owner, rootRunId: 'invalid' }, { maxChildren: 6, tokenBudget: 100 }), /child limit/);
    for (const id of ['one', 'two', 'three']) ledger.allocate(owner, request(id));

    db.exec('BEGIN IMMEDIATE');
    const last = ledger.allocate(owner, request('last'));
    assert.throws(() => competing.allocate(owner, request('competitor')), /locked/);
    assert.equal(competing.listChildren(owner).length, 3);
    db.exec('COMMIT');

    assert.throws(() => competing.allocate(owner, request('competitor')), /slot limit/);
    const replay = competing.allocate(owner, { ...request('last'), model: ' mock/model ', allowedPaths: ['src/a.ts', 'src/b.ts', 'src/a.ts'] });
    assert.equal(last.replayed, false);
    assert.deepEqual(replay, { run: last.run, replayed: true });
    assert.deepEqual([last.run.rootRunId, last.run.parentRunId, last.run.depth], ['root', 'root', 1]);
    assert.notEqual(last.run.runId, root.runId);
    for (const change of [{ context: 'new context' }, { baseline: 'baseline-b' }, { reservedCostMicros: 6 }, { allowedPaths: [] }]) {
      assert.throws(() => competing.allocate(owner, { ...request('last'), ...change }), /allocation replay mismatch/);
    }
    assert.equal(competing.listChildren(owner).length, 4);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('reserves both budgets and atomically rolls back a failed allocation receipt', () => {
  using db = new DatabaseSync(':memory:');
  const ledger = supervisorLedger(db);
  ledger.openRoot(owner, { tokenBudget: 20, costBudgetMicros: 10, maxChildren: 3 });
  assert.throws(() => ledger.allocate(owner, { ...request('unknown'), reservedCostMicros: undefined }), /cost reservation required/);
  assert.throws(() => ledger.allocate(owner, { ...request('fraction'), reservedTokens: 1.5 }), /reserved tokens/);
  const first = ledger.allocate(owner, request('first')).run;
  assert.throws(() => ledger.allocate(owner, { ...request('token'), reservedTokens: 11 }), /token budget/);
  assert.throws(() => ledger.allocate(owner, { ...request('cost'), reservedCostMicros: 6 }), /cost budget/);

  db.exec(`CREATE TRIGGER reject_allocation BEFORE INSERT ON supervisor_chunks WHEN NEW.body = 'allocated'
    BEGIN SELECT RAISE(ABORT, 'test receipt failure'); END; BEGIN IMMEDIATE;`);
  assert.throws(() => ledger.allocate(owner, request('second')), /test receipt failure/);
  assert.equal(db.isTransaction, true);
  assert.deepEqual(ledger.listChildren(owner), [first]);
  db.exec('DROP TRIGGER reject_allocation; COMMIT');
  const second = ledger.allocate(owner, request('second'));
  assert.equal(second.replayed, false);
  assert.throws(() => ledger.allocate(owner, { ...request('third'), reservedTokens: 0, reservedCostMicros: 1 }), /cost budget/);
});

test('reopens persisted runs and only permits an unclaimed child to be dispatched', () => {
  const directory = mkdtempSync(join(tmpdir(), 'supervisor-restart-'));
  try {
    const path = join(directory, 'chat.sqlite');
    let active: SupervisorChildIdentity;
    let pending: SupervisorChildIdentity;
    {
      using db = new DatabaseSync(path);
      const ledger = supervisorLedger(db);
      ledger.openRoot(owner, { tokenBudget: 20, costBudgetMicros: 10 });
      active = identity(ledger.allocate(owner, request('active')).run.runId);
      pending = identity(ledger.allocate(owner, request('pending')).run.runId);
      assert.equal(ledger.claim(active), true);
      assert.equal(ledger.claim(active), false);
      ledger.appendMessage(active, active.runId, message);
    }
    {
      using db = new DatabaseSync(path);
      const ledger = supervisorLedger(db);
      assert.equal(ledger.getRoot(owner).costBudgetMicros, 10);
      assert.deepEqual(ledger.listChildren(owner).map(run => run.status), ['running', 'allocated']);
      assert.equal(ledger.recoverAbandonedRuns(), 1);
      assert.equal(ledger.recoverAbandonedRuns(), 0);
      assert.deepEqual(ledger.listChildren(owner).map(run => run.status), ['interrupted', 'allocated']);
      assert.equal(ledger.claim(active), false);
      assert.equal(ledger.interrupt(owner, active.runId).status, 'interrupted');
      assert.equal(ledger.interrupt(owner, active.runId).status, 'interrupted');
      assert.equal(ledger.claim(pending), true);
      assert.throws(() => ledger.allocate(owner, request('retry')), /token budget/);
      const replay = ledger.allocate(owner, request('active'));
      assert.equal(replay.replayed, true);
      assert.equal(replay.run.status, 'interrupted');
      assert.equal(replay.run.runId, active.runId);
      assert.deepEqual(ledger.readTranscript(active, active.runId).map(chunk => chunk.body), ['allocated', 'running', 'progress', 'interrupted']);
      assert.equal(ledger.claim(active), false);
      assert.deepEqual(ledger.settle(owner, active.runId, done).settlement, done);
    }
    {
      using db = new DatabaseSync(path);
      const ledger = supervisorLedger(db);
      assert.deepEqual(ledger.allocate(owner, request('active')).run.settlement, done);
      assert.equal(ledger.allocate(owner, { ...request('deliberate retry'), reservedTokens: 8, reservedCostMicros: 4 }).replayed, false);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('scope checks protect conversations, projects, roots, and sibling transcripts', () => {
  using db = new DatabaseSync(':memory:');
  const ledger = supervisorLedger(db);
  ledger.openRoot(owner, { tokenBudget: 40 });
  const first = identity(ledger.allocate(owner, request('shared request ID')).run.runId);
  const sibling = identity(ledger.allocate(owner, request('sibling')).run.runId);
  for (const boundary of [{ conversationId: 'other' }, { projectId: null }, { projectId: 'other' }, { rootRunId: 'other' }]) {
    const other = { ...owner, ...boundary };
    ledger.openRoot(other, { tokenBudget: 40 });
    assert.notEqual(ledger.allocate(other, request('shared request ID')).run.runId, first.runId);
    assert.throws(() => ledger.readTranscript(other, first.runId), /caller scope/);
    assert.throws(() => ledger.appendMessage(other, first.runId, message), /caller scope/);
    assert.throws(() => ledger.interrupt(other, first.runId), /caller scope/);
    assert.throws(() => ledger.settle(other, first.runId, done), /caller scope/);
    assert.throws(() => ledger.claim({ ...first, ...boundary }), /caller scope/);
  }
  assert.throws(() => ledger.allocate(first as unknown as SupervisorOwner, request('nested')), /owner identity/);
  assert.throws(() => ledger.readTranscript(first, owner.rootRunId), /caller scope/);
  assert.throws(() => ledger.readTranscript(first, sibling.runId), /caller scope/);
  assert.throws(() => ledger.appendMessage(first, sibling.runId, message), /caller scope/);
  assert.throws(() => ledger.settle(first, sibling.runId, done), /caller scope/);
  const unicodeOwner = { ...owner, projectId: '\uFFFD' };
  ledger.openRoot(unicodeOwner, { tokenBudget: 40 });
  assert.throws(() => ledger.getRoot({ ...owner, projectId: '\uD800' }), /project ID/);
  const chunk = ledger.appendMessage(first, first.runId, message);
  assert.deepEqual(ledger.readTranscript(owner, first.runId, 1), [chunk]);
});

test('settles idempotently, charges actual usage, and retains ordered bounded chunks', () => {
  using db = new DatabaseSync(':memory:');
  const ledger = supervisorLedger(db);
  ledger.openRoot(owner, { tokenBudget: 20, costBudgetMicros: 10 });
  const first = identity(ledger.allocate(owner, request('first')).run.runId);
  assert.throws(() => ledger.settle(first, first.runId, done), /unclaimed/);
  assert.equal(ledger.claim(first), true);
  const { messages, bodyBytes, labelBytes } = SUPERVISOR_TRANSCRIPT_LIMITS;
  assert.throws(() => ledger.appendMessage(first, first.runId, { ...message, sender: '你'.repeat(86) }), /sender/);
  assert.throws(() => ledger.appendMessage(first, first.runId, { ...message, model: '你'.repeat(86) }), /model/);
  assert.throws(() => ledger.appendMessage(first, first.runId, { ...message, body: '你'.repeat(Math.ceil(bodyBytes / 3)) }), /message body/);
  ledger.appendMessage(first, first.runId, { ...message, sender: 'a'.repeat(labelBytes), model: 'b'.repeat(labelBytes), body: 'c'.repeat(bodyBytes) });
  for (let index = 0; index < messages; index++) ledger.appendMessage(first, first.runId, { ...message, body: String(index) });

  const settled = ledger.settle(first, first.runId, done);
  assert.deepEqual(ledger.settle(owner, first.runId, done), settled);
  assert.throws(() => ledger.settle(first, first.runId, { ...done, actualTokens: 3 }), /settlement replay mismatch/);
  const transcript = ledger.readTranscript(first, first.runId);
  assert.deepEqual(transcript.filter(chunk => chunk.kind === 'lifecycle').map(chunk => chunk.body), ['allocated', 'running', 'settled:succeeded']);
  assert.deepEqual(transcript.filter(chunk => chunk.kind === 'message').map(chunk => chunk.body), Array.from({ length: messages }, (_, index) => String(index)));
  assert.deepEqual(transcript.slice(0, 3).map(chunk => chunk.sequence), [1, 2, 4]);
  assert.deepEqual(ledger.readTranscript(first, first.runId, transcript.at(-2)!.sequence), [transcript.at(-1)]);

  const second = identity(ledger.allocate(owner, { ...request('second'), reservedTokens: 18, reservedCostMicros: 9 }).run.runId);
  ledger.claim(second);
  ledger.settle(second, second.runId, { outcome: 'failed', actualTokens: 0, result: 'provider omitted cost' });
  assert.throws(() => ledger.allocate(owner, { ...request('third'), reservedCostMicros: 1 }), /cost budget/);
  const third = identity(ledger.allocate(owner, { ...request('third'), reservedCostMicros: 0 }).run.runId);
  const cancelled = { outcome: 'cancelled', actualTokens: 0, actualCostMicros: 0, result: '' } as const;
  assert.deepEqual(ledger.settle(owner, third.runId, cancelled).settlement, cancelled);
  assert.equal(ledger.claim(third), false);
});

test('records an actual overrun and blocks further allocations', () => {
  using db = new DatabaseSync(':memory:');
  const ledger = supervisorLedger(db);
  ledger.openRoot(owner, { tokenBudget: 10, costBudgetMicros: 5 });
  const child = identity(ledger.allocate(owner, request('first')).run.runId);
  assert.equal(ledger.claim(child), true);
  const overrun = { ...done, actualTokens: 11, actualCostMicros: 6 };
  assert.deepEqual(ledger.settle(child, child.runId, overrun).settlement, overrun);
  assert.throws(() => ledger.allocate(owner, { ...request('second'), reservedTokens: 0, reservedCostMicros: 0 }), /token budget/);
});


test('writer leases reject overlapping paths across conversations while allowing disjoint writes', () => {
  using db = new DatabaseSync(':memory:');
  const ledger = supervisorLedger(db);
  const other: SupervisorOwner = { ...owner, conversationId: 'other-conversation', rootRunId: 'other-root' };
  const unrelated: SupervisorOwner = { ...other, projectId: 'another-project' };
  for (const scope of [owner, other, unrelated]) ledger.openRoot(scope, { tokenBudget: 100 });
  const writer = (id: string, path: string): SupervisorAllocation => ({ ...request(id), role: 'writer', allowedPaths: [path] });
  const first = ledger.allocate(owner, writer('first', 'src/a'));
  assert.throws(() => ledger.allocate(other, writer('overlap', 'src/a/nested.ts')), /lease overlaps/);
  assert.throws(() => ledger.allocate(other, writer('overlap', 'src')), /lease overlaps/);
  assert.equal(ledger.allocate(owner, writer('first', 'src/a')).replayed, true);
  assert.equal(ledger.allocate(other, writer('neighbor', 'src/abc')).replayed, false);
  assert.equal(ledger.allocate(unrelated, writer('separate', 'src/a')).replayed, false);
  assert.equal(ledger.claim(identity(first.run.runId)), true);
  ledger.settle(identity(first.run.runId), first.run.runId, done);
  assert.equal(ledger.allocate(other, writer('overlap', 'src/a/nested.ts')).replayed, false);
});

test('K10 interrupted writer loses its live guard and another owner can claim the released path once', t => {
  const directory = realpathSync.native(mkdtempSync(join(tmpRoot, 'k10-ledger-')));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 4 }));
  const file = join(directory, 'chat.sqlite');
  using db = new DatabaseSync(file);
  using otherDb = new DatabaseSync(file);
  const ledger = supervisorLedger(db);
  const other = supervisorLedger(otherDb);
  const secondOwner = { ...owner, conversationId: 'second', rootRunId: 'second-root' };
  ledger.openRoot(owner, { tokenBudget: 100 });
  other.openRoot(secondOwner, { tokenBudget: 100 });
  const writer = (id: string): SupervisorAllocation => ({ ...request(id), role: 'writer', allowedPaths: ['src/owned.ts'] });
  const first = identity(ledger.allocate(owner, writer('first')).run.runId);
  const target = join(directory, 'src', 'owned.ts');
  const guard = supervisorWriteGuard(directory, ['src/owned.ts'], () =>
    ledger.listChildren(owner).some(run => run.runId === first.runId && run.status === 'running'));
  assert.ok(guard(target), 'allocated work cannot write before a successful claim');
  assert.equal(ledger.claim(first), true);
  assert.equal(other.claim(first), false, 'a second connection cannot dispatch it again');
  assert.equal(guard(target), null);
  assert.ok(guard(join(directory, 'src', 'neighbor.ts')));
  assert.throws(() => other.allocate(secondOwner, writer('second')), /lease overlaps/);
  assert.equal(other.recoverAbandonedRuns(), 1);
  assert.ok(guard(target), 'the previous writer loses permission after recovery');
  assert.equal(ledger.claim(first), false, 'an interrupted run cannot claim again');
  const second = other.allocate(secondOwner, writer('second')).run;
  const secondIdentity: SupervisorChildIdentity = { ...secondOwner, kind: 'child', runId: second.runId };
  assert.equal(other.claim(secondIdentity), true);
  assert.equal(ledger.claim(secondIdentity), false);
});
