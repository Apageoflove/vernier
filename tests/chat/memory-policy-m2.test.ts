import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { createMemoryPolicy, type MemoryDraft } from '../../src/chat/memory-policy.ts';
import { commitMemoryFiles, readActiveMemoryEntry, readMemoryFiles, readMemoryScopeIndex } from '../../src/chat/memory-files.ts';

const host = { projectId: 'a', agentId: 'writer', mode: 'build', sharedScopes: ['group'], global: true, canApprove: true };
const draft: MemoryDraft = { scope: 'project:a', type: 'fact', source_kind: 'observed', source_events: ['event-a'], text: 'original' };
function fixture(t: TestContext) {
  const runtime = mkdtempSync(join(tmpdir(), 'memory-policy-m2-'));
  t.after(() => rmSync(runtime, { recursive: true, force: true }));
  return runtime;
}

const moduleUrl = new URL('../../src/chat/memory-policy.ts', import.meta.url).href;
async function invoke(runtime: string, method: string, args: unknown[]) {
  const script = `import { createMemoryPolicy } from ${JSON.stringify(moduleUrl)};
    const result = await createMemoryPolicy(process.argv[1])[process.argv[2]](...JSON.parse(process.argv[3]));
    console.log(JSON.stringify(result));`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, runtime, method, JSON.stringify(args)]);
  return JSON.parse(stdout);
}

test('independent processes submit and approve once; exact replacement and source survive restart', async t => {
  const runtime = fixture(t);
  const policy = createMemoryPolicy(runtime);
  const original = await policy.submit(host, draft);
  const replacement = { ...draft, text: 'replacement', source_events: ['event-b'], supersedes: [original.id] };
  const args = [host, replacement, { idempotencyKey: 'replace' }];
  const [one, two] = await Promise.all([invoke(runtime, 'submit', args), invoke(runtime, 'submit', args)]);
  assert.deepEqual(one, two);
  assert.equal(one.status, 'proposed');
  const allowed = new Set([draft.scope]);
  assert.doesNotMatch(readMemoryScopeIndex(runtime, draft.scope, allowed), /replacement/);
  const dir = dirname(dirname(readActiveMemoryEntry(runtime, draft.scope, original.id, allowed)!.path));
  const pending = readdirSync(join(dir, 'proposed'));
  assert.equal(pending.length, 1);
  assert.equal(readFileSync(join(dir, 'proposed', pending[0]!), 'utf8'), replacement.text);
  const approve = [host, one.id, 'approve'];
  const approved = await Promise.all([invoke(runtime, 'decide', approve), invoke(runtime, 'decide', approve)]);
  assert.deepEqual(approved[0], approved[1]);
  const saved = readMemoryFiles(runtime);
  assert.equal(Number(saved.revision), 3);
  const retired = saved.entries.find(row => row.id === original.id)!;
  assert.equal(retired.status, 'superseded');
  assert.deepEqual(retired.source_events, original.source_events);
  assert.deepEqual(approved[0].source_events, replacement.source_events);
  const current = readActiveMemoryEntry(runtime, draft.scope, one.id, allowed)!;
  assert.equal(readFileSync(current.path, 'utf8'), replacement.text);
  const archive = join(dirname(dirname(current.path)), 'archive');
  assert.equal(readFileSync(join(archive, readdirSync(archive)[0]!), 'utf8'), original.text);
  assert.match(readMemoryScopeIndex(runtime, draft.scope, allowed), /replacement/);
  assert.deepEqual(await invoke(runtime, 'submit', args), approved[0]);
  await assert.rejects(policy.submit(host, { ...replacement, text: 'changed' }, args[2] as {idempotencyKey: string}), { code: 'conflict' });
  assert.equal(readMemoryFiles(runtime).revision, saved.revision);
});

test('scope collisions, grant restrictions and global inference fail closed', async t => {
  const runtime = fixture(t);
  const policy = createMemoryPolicy(runtime);
  const proposal = await policy.submit(host, draft, { sessionEnd: true });
  const snapshot = readMemoryFiles(runtime);
  const shared = { ...proposal, scope: 'shared:group', text: 'other evidence' };
  await commitMemoryFiles(runtime, { expectedRevision: snapshot.revision, upserts: [shared] });
  await assert.rejects(policy.decide(host, proposal.id, 'approve'), {code: 'conflict'});
  await assert.rejects(policy.decide({ ...host, sharedOnly: true }, proposal.id, 'approve', draft.scope), {code: 'denied'});
  await assert.rejects(policy.decide({ ...host, readOnly: true }, proposal.id, 'approve'), {code: 'denied'});
  await assert.rejects(policy.submit(host, { ...draft, scope: 'global', source_kind: 'inferred' }), {code: 'denied'});
  await assert.rejects(policy.submit({ ...host, preferencesOnly: true }, draft), {code: 'denied'});
  assert.equal((await policy.decide(host, proposal.id, 'reject', 'shared:group')).text, shared.text);
  assert.equal((await policy.proposals(host)).length, 1);
  assert.equal((await policy.decide(host, proposal.id, 'approve', draft.scope)).scope, draft.scope);
  await assert.rejects(policy.submit(host, { ...draft, scope: 'global', supersedes: [proposal.id] }), {code: 'conflict'});
});

test('policy writes, decisions and proposal lists do not open an ungranted topic', async t => {
  const runtime = fixture(t);
  const policy = createMemoryPolicy(runtime);
  const foreign = await policy.submit({ ...host, projectId: 'b' }, { ...draft, scope: 'project:b' });
  rmSync(readActiveMemoryEntry(runtime, foreign.scope, foreign.id, new Set([foreign.scope]))!.path);
  const pending = await policy.submit(host, draft, { sessionEnd: true });
  assert.deepEqual(await policy.proposals(host), [pending]);
  assert.equal((await policy.decide(host, pending.id, 'approve')).status, 'active');
  const second = await policy.submit(host, { ...draft, source_events: ['different-event'] });
  assert.equal(second.id, pending.id);
  assert.deepEqual(second.source_events, [...pending.source_events, 'different-event']);
});

test('new processes corroborate an approved fact once per new event', async t => {
  const runtime = fixture(t);
  const pending = await invoke(runtime, 'submit', [host, draft, { requireReview: true }]);
  await invoke(runtime, 'decide', [host, pending.id, 'approve', draft.scope]);
  const submit = (event: string) => invoke(runtime, 'submit', [host, { ...draft, source_events: [event] }, { requireReview: true }]);
  const sources = ['turn-b', 'turn-c', 'turn-b'];
  for (const entry of await Promise.all(sources.map(submit))) {
    assert.equal(entry.id, pending.id);
    assert.equal(entry.status, 'active');
  }
  const saved = readMemoryFiles(runtime);
  assert.equal(saved.entries.length, 1);
  assert.deepEqual([...saved.entries[0]!.source_events].sort(), ['event-a', 'turn-b', 'turn-c']);
  assert.equal(Number(saved.revision), 4);
  await Promise.all(sources.map(submit));
  assert.deepEqual(readMemoryFiles(runtime), saved);
});
