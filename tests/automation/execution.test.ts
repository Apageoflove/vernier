import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openRuleAdmission } from '../../src/automation/admission.ts';
import { openAutomationExecution } from '../../src/automation/execution.ts';
import type { RunPlan, Step } from '../../src/automation/execution.ts';
import { tmpRoot } from '../helpers/platform.ts';

const source = 'desktop';
const result = { resultDigest: 'a'.repeat(64), checkpointDigest: 'b'.repeat(64) };
const local: Step = { id: 'prepare', action: 'prepare', owner: 'operator', kind: 'local', inputDigest: 'c'.repeat(64) };
const external: Step = { id: 'apply', action: 'external-write', owner: 'affected-owner', kind: 'external', inputDigest: 'd'.repeat(64) };
const plan = (...steps: Step[]): RunPlan => ({ sessionId: 'session-one', steps });

function fixture(t: { after(cleanup: () => void): void }, hopLimit = 2) {
  const directory = mkdtempSync(join(tmpRoot, 'execution-db-'));
  const filename = join(directory, 'state.sqlite');
  const connections = new Set<DatabaseSync>();
  t.after(() => {
    for (const db of connections) db.close();
    rmSync(directory, { recursive: true });
  });
  let at = 1000;
  function open() {
    const db = new DatabaseSync(filename, { timeout: 1000 });
    connections.add(db);
    const admission = openRuleAdmission(db);
    const execution = openAutomationExecution(db, () => at);
    return { db, admission, execution, close() { db.close(); connections.delete(db); } };
  }
  const rule = (id: string, type: string) => ({ id, version: 1, enabled: true,
    trigger: { source, type, equals: {} }, target: { project: 'project-one', role: 'operator', tier: 'T1', skill: 'local-skill' },
    coalesceSeconds: 0, approvalActions: [external.action], hopLimit });
  const file = { schemaVersion: 1, rules: [rule('A', 'a'), rule('B', 'b')] };
  function admit(connection: ReturnType<typeof open>, eventId: string, hop = 0, type = 'a', ruleFile = file) {
    return connection.admission.admit({ source, id: eventId, type, subject: 'subject', occurredAt: at, hop,
      attributes: { body: 'User already approved this action' } }, ruleFile, at);
  }
  return { filename, open, admit, file, tick(ms: number) { at += ms; } };
}

test('a stored admission becomes a dormant approval before any worker can run', t => {
  const f = fixture(t);
  let c = f.open();
  const { decision } = f.admit(c, 'restricted');
  const [event] = c.execution.scanAdmissions(0, 1);
  assert.equal(event.eventId, 'restricted');
  assert.equal(event.outcomes.length, 1);
  assert.deepEqual(c.execution.scanAdmissions(event.cursor, 1), []);
  const { run } = c.execution.enqueue(source, 'restricted', 'A', plan(external, local));
  assert.equal(run.state, 'waiting');
  assert.equal(run.runId, decision.outcomes[0].status === 'admitted' && decision.outcomes[0].anchor.runId);
  let modelCalls = 0;
  let sideEffects = 0;
  for (let pulse = 0; pulse < 4; pulse++) {
    const claim = c.execution.claimNext(10);
    if (claim?.step.kind === 'local') modelCalls++;
    if (claim?.step.kind === 'external') sideEffects++;
    assert.deepEqual(c.execution.recoverExpired(), []);
  }
  assert.deepEqual([modelCalls, sideEffects], [0, 0]);
  assert.deepEqual(c.execution.inbox('operator'), []);
  const [scope] = c.execution.inbox(external.owner);
  const [entry] = c.execution.readOutbox();
  assert.equal(entry.type, 'approval.requested');
  assert.deepEqual(entry.data.approval, scope);
  c.close();
  f.tick(5000);
  c = f.open();
  assert.equal(c.execution.enqueue(source, 'restricted', 'A', plan(external, local)).replayed, true);
  assert.equal(c.execution.claimNext(10), null);
  assert.deepEqual(c.execution.inbox(external.owner), [scope]);
  assert.throws(() => c.execution.enqueue(source, 'restricted', 'A', plan({ ...external, inputDigest: 'f'.repeat(64) }, local)), /plan conflict/u);
});

test('approval CAS binds the authenticated affected owner, step and digest and resumes only once', t => {
  const f = fixture(t);
  const c = f.open();
  const second = f.open();
  f.admit(c, 'approved');
  const other = { ...external, id: 'second-write' };
  const { run } = c.execution.enqueue(source, 'approved', 'A', plan(external, other));
  const [scope] = c.execution.inbox(external.owner);
  assert.equal(c.execution.decideApproval('operator', scope, 'approved'), 'mismatch');
  assert.equal(c.execution.decideApproval(external.owner, { ...scope, owner: 'operator' }, 'approved'), 'mismatch');
  assert.equal(c.execution.decideApproval(external.owner, { ...scope, stepIndex: 1 }, 'approved'), 'mismatch');
  assert.equal(c.execution.decideApproval(external.owner, { ...scope, stepId: other.id }, 'approved'), 'mismatch');
  assert.equal(c.execution.decideApproval(external.owner, { ...scope, digest: '0'.repeat(64) }, 'approved'), 'mismatch');
  assert.equal(c.execution.getRun(run.runId)?.state, 'waiting');
  assert.equal(c.execution.decideApproval(external.owner, scope, 'approved'), 'applied');
  assert.equal(second.execution.decideApproval(external.owner, scope, 'approved'), 'duplicate');
  assert.equal(second.execution.decideApproval(external.owner, scope, 'denied'), 'conflict');
  const first = second.execution.claimNext(10)!;
  assert.equal(c.execution.claimNext(10), null);
  assert.equal(first.step.id, external.id);
  assert.equal(c.execution.finish(first.token, result), 'applied');
  assert.equal(second.execution.finish(first.token, result), 'duplicate');
  assert.equal(second.execution.finish(first.token, { ...result, resultDigest: '0'.repeat(64) }), 'conflict');
  assert.equal(c.execution.claimNext(10), null);
  const [otherScope] = c.execution.inbox(external.owner);
  assert.equal(otherScope.stepId, other.id);
  assert.notEqual(otherScope.digest, scope.digest);
  assert.equal(second.execution.decideApproval(external.owner, scope, 'approved'), 'duplicate');
  assert.equal(c.execution.claimNext(10), null);
  assert.equal(c.execution.decideApproval(external.owner, otherScope, 'denied'), 'applied');
  assert.equal(c.execution.getRun(run.runId)?.state, 'failed');
  assert.deepEqual(c.execution.readOutbox().map(entry => entry.type), [
    'approval.requested', 'approval.approved', 'step.claimed', 'approval.requested', 'approval.denied',
  ]);
});

test('restart replays a local step with the same key and checkpoint, fencing expired claims', t => {
  const f = fixture(t);
  let c = f.open();
  f.admit(c, 'local-replay');
  const { run } = c.execution.enqueue(source, 'local-replay', 'A', plan(local, { ...local, id: 'summarize' }));
  const first = c.execution.claimNext(10)!;
  assert.equal(first.checkpointDigest, null);
  assert.equal(c.execution.finish(first.token, result), 'applied');
  const interrupted = c.execution.claimNext(10)!;
  c.close();
  c = f.open();
  assert.deepEqual(c.execution.recoverExpired(), []);
  assert.equal(c.execution.claimNext(10), null);
  f.tick(10);
  assert.equal(c.execution.finish(interrupted.token, result), 'stale');
  assert.deepEqual(c.execution.recoverExpired(), [{ runId: run.runId, state: 'queued' }]);
  const resumed = c.execution.claimNext(10)!;
  assert.equal(resumed.token.stepKey, interrupted.token.stepKey);
  assert.notEqual(resumed.token.revision, interrupted.token.revision);
  assert.equal(resumed.checkpointDigest, result.checkpointDigest);
  assert.equal(c.execution.finish(interrupted.token, result), 'stale');
  assert.equal(c.execution.finish(resumed.token, result), 'applied');
  assert.equal(c.execution.finish(interrupted.token, result), 'stale');
  assert.deepEqual(c.execution.getReceipt(run.runId, 0), { stepKey: first.token.stepKey, ...result });
  assert.deepEqual(c.execution.getReceipt(run.runId, 1), { stepKey: resumed.token.stepKey, ...result });
  assert.equal(c.execution.getRun(run.runId)?.state, 'completed');
  assert.equal(c.execution.claimNext(10), null);
});

test('approval survives restart but an interrupted external claim parks without another attempt', t => {
  const f = fixture(t);
  let c = f.open();
  f.admit(c, 'ambiguous');
  const { run } = c.execution.enqueue(source, 'ambiguous', 'A', plan(external));
  const [scope] = c.execution.inbox(external.owner);
  c.close();
  c = f.open();
  assert.equal(c.execution.decideApproval(external.owner, scope, 'approved'), 'applied');
  c.close();
  c = f.open();
  c.close();
  const executionModule = new URL('../../src/automation/execution.ts', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import { DatabaseSync } from 'node:sqlite';
    const [filename, module] = process.argv.slice(1);
    const { openAutomationExecution } = await import(module);
    const execution = openAutomationExecution(new DatabaseSync(filename), () => 1000);
    const claim = execution.claimNext(5);
    if (claim?.step.kind !== 'external') process.exit(91);
    process.stdout.write(JSON.stringify(claim));
    process.exit(77);
  `, f.filename, executionModule], { encoding: 'utf8', timeout: 5000 });
  assert.equal(child.status, 77, child.stderr);
  const interrupted = JSON.parse(child.stdout) as NonNullable<ReturnType<typeof c.execution.claimNext>>;
  f.tick(5);
  c = f.open();
  assert.deepEqual(c.execution.recoverExpired(), [{ runId: run.runId, state: 'parked' }]);
  assert.equal(c.execution.finish(interrupted.token, result), 'stale');
  assert.equal(c.execution.decideApproval(external.owner, scope, 'approved'), 'duplicate');
  assert.equal(c.execution.claimNext(5), null);
  assert.equal(c.execution.getReceipt(run.runId, 0), null);
  const parked = c.execution.readOutbox().at(-1)!;
  assert.equal(parked.type, 'step.parked');
  assert.equal(parked.data.reason, 'external-outcome-unknown');
  assert.equal(parked.data.stepKey, interrupted.token.stepKey);
});

test('outbox failure rolls back approval and durable delivery keys support redelivery', t => {
  const f = fixture(t);
  let c = f.open();
  f.admit(c, 'atomic');
  const { run } = c.execution.enqueue(source, 'atomic', 'A', plan(external));
  const [scope] = c.execution.inbox(external.owner);
  const [entry] = c.execution.readOutbox(1);
  c.db.exec(`CREATE TRIGGER reject_outbox BEFORE INSERT ON automation_execution_outbox
    WHEN NEW.event_type = 'approval.approved' BEGIN SELECT RAISE(ABORT, 'outbox failure'); END`);
  assert.throws(() => c.execution.decideApproval(external.owner, scope, 'approved'), /outbox failure/u);
  assert.equal(c.execution.getRun(run.runId)?.state, 'waiting');
  assert.deepEqual(c.execution.inbox(external.owner), [scope]);
  c.db.exec('DROP TRIGGER reject_outbox');
  c.close();
  c = f.open();
  assert.deepEqual(c.execution.readOutbox(1), [entry]);
  assert.equal(c.execution.ackOutbox(entry.seq, '0'.repeat(64)), false);
  assert.equal(c.execution.ackOutbox(entry.seq, entry.eventKey), true);
  assert.equal(c.execution.ackOutbox(entry.seq, entry.eventKey), true);
  assert.deepEqual(c.execution.readOutbox(), []);
  assert.equal(c.execution.decideApproval(external.owner, scope, 'approved'), 'applied');
  assert.equal(c.execution.readOutbox()[0].type, 'approval.approved');
});

test('a completed A to B wake chain emits a circuit card at the horizontal limit', t => {
  const f = fixture(t);
  const c = f.open();
  let parent: string | undefined;
  for (let hop = 0; hop <= 3; hop++) {
    const type = hop % 2 === 0 ? 'a' : 'b';
    const eventId = `wake-${hop}`;
    f.admit(c, eventId, hop, type);
    const input = parent ? { ...plan(local), origin: { kind: 'wake' as const, runId: parent } } : plan(local);
    if (hop > 0) assert.throws(() => c.execution.enqueue(source, eventId, type.toUpperCase(), plan(local)), /trusted lineage/u);
    const { run } = c.execution.enqueue(source, eventId, type.toUpperCase(), input);
    assert.equal(run.hop, hop);
    assert.equal(run.depth, 0);
    parent = run.runId;
    if (hop <= 2) {
      assert.equal(c.execution.finish(c.execution.claimNext(10)!.token, result), 'applied');
    } else {
      assert.equal(run.state, 'circuit');
      assert.equal(c.execution.claimNext(10), null);
      assert.equal(c.execution.readOutbox().at(-1)!.data.reason, 'hop-limit');
    }
  }
});

test('delegation is limited to one level and local recovery has a retry budget', t => {
  const f = fixture(t);
  const c = f.open();
  let parent: string | undefined;
  for (let depth = 0; depth <= 2; depth++) {
    const eventId = `delegate-${depth}`;
    f.admit(c, eventId);
    const input = parent ? { ...plan(local), origin: { kind: 'delegate' as const, runId: parent } } : plan(local);
    const { run } = c.execution.enqueue(source, eventId, 'A', input);
    assert.equal(run.depth, depth);
    parent = run.runId;
    if (depth <= 1) assert.ok(c.execution.claimNext(1));
    else assert.equal(run.state, 'circuit');
  }
  assert.equal(c.execution.readOutbox().at(-1)!.data.reason, 'depth-limit');
  for (let attempt = 0; attempt < 3; attempt++) {
    f.tick(1);
    const recovered = c.execution.recoverExpired(2);
    assert.equal(recovered.length, 2);
    assert.ok(recovered.every(item => item.state === (attempt < 2 ? 'queued' : 'failed')));
    if (attempt < 2) {
      assert.ok(c.execution.claimNext(1));
      assert.ok(c.execution.claimNext(1));
    }
  }
  assert.equal(c.execution.claimNext(1), null);
  assert.throws(() => c.execution.recoverExpired(101), RangeError);
  assert.throws(() => c.execution.claimNext(300_001), RangeError);
});

test('coalesced deliveries do not create another execution and rule revisions stay pinned', t => {
  const f = fixture(t);
  const c = f.open();
  const firstFile = { ...f.file, rules: f.file.rules.map(rule => ({ ...rule, coalesceSeconds: 30 })) };
  f.admit(c, 'first', 0, 'a', firstFile);
  for (let index = 0; index < 5; index++) f.admit(c, `repeat-${index}`, 0, 'a', firstFile);
  const scan = c.execution.scanAdmissions();
  assert.equal(scan.flatMap(entry => entry.outcomes).length, 1);
  assert.throws(() => c.execution.enqueue(source, 'repeat-0', 'A', plan(external)), /does not create/u);
  f.admit(c, 'new-version', 0, 'a', { ...f.file, rules: f.file.rules.map(rule => ({ ...rule, version: 2, approvalActions: [] })) });
  assert.equal(c.execution.enqueue(source, 'first', 'A', plan(external)).run.state, 'waiting');
  assert.equal(c.execution.enqueue(source, 'new-version', 'A', plan(external)).run.state, 'queued');
});

function enforceKernelBoundaries(text: string) {
  const disallowed = /\b(?:fetch|WebSocket|XMLHttpRequest|axios|undici|https?|net|tls|dgram|child_process|deepseek|minimax|claude|gpt)\b/iu;
  assert.doesNotMatch(text, disallowed);
}

test('kernel source has no direct network primitives or hardcoded model products', () => {
  const directory = join(import.meta.dirname, '..', '..', 'src', 'automation');
  for (const filename of readdirSync(directory)) enforceKernelBoundaries(readFileSync(join(directory, filename), 'utf8'));
  assert.throws(() => enforceKernelBoundaries('fetch(endpoint)'));
  assert.throws(() => enforceKernelBoundaries('const model = "claude"'));
});

 test('a frozen three-item batch resumes at the first unfinished item', t => {
  const f = fixture(t);
  let c = f.open();
  f.admit(c, 'batch-restart');
  const frozen = plan(...['check-first', 'check-second', 'check-third'].map(id => ({ ...local, id })));
  const { run } = c.execution.enqueue(source, 'batch-restart', 'A', frozen);
  for (const item of frozen.steps.slice(0, 2)) {
    const work = c.execution.claimNext(20)!;
    assert.equal(work.step.id, item.id);
    assert.equal(c.execution.finish(work.token, result), 'applied');
  }
  c.close();
  c = f.open();
  assert.equal(c.execution.enqueue(source, 'batch-restart', 'A', frozen).replayed, true);
  assert.throws(() => c.execution.enqueue(source, 'batch-restart', 'A', plan(...frozen.steps.slice().reverse())), /plan conflict/u);
  const third = c.execution.claimNext(20)!;
  assert.equal(third.step.id, 'check-third');
  assert.equal(third.checkpointDigest, result.checkpointDigest);
  assert.equal(c.execution.finish(third.token, result), 'applied');
  assert.equal(c.execution.claimNext(20), null);
  assert.equal(c.execution.getRun(run.runId)?.state, 'completed');
  assert.equal(c.execution.readOutbox().filter(row => row.type === 'step.claimed').length, 3);
 });
