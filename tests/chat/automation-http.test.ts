import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { createWorkbenchAutomation, automationOperator } from '../../src/chat/automation.ts';
import { createEventBus, openChatStore } from '../../src/chat/store.ts';
import { projectStore } from '../../src/chat/projects.ts';
import type { Conversation, Turn } from '../../src/chat/types.ts';
import { createChatStack } from '../../src/chat/index.ts';
import { startWorkbench } from '../../src/workbench/server.ts';

const controller = { list: () => ({ tasks: [] }), inspect: () => null, create: () => ({}), act: () => ({}) };
const api = '/api/chat/automation';
const root = process.env.HARNESS_DATA_ROOT ?? join(import.meta.dirname, '..', '..', 'test-data');

test('authenticated automation processes real Workbench events and resumes one durable local record', { timeout: 20_000 }, async t => {
  mkdirSync(root, { recursive: true });
  const scratch = mkdtempSync(join(root, 'automation-http-'));
  const runtime = join(scratch, 'runtime');
  const project = join(scratch, 'project');
  mkdirSync(project);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== '127.0.0.1') return Promise.reject(new Error('External requests are disabled in the automation fixture'));
    return originalFetch(input, init);
  };
  let stack: Awaited<ReturnType<typeof createChatStack>> | undefined;
  let server: Awaited<ReturnType<typeof startWorkbench>> | undefined;
  let entry: URL;
  const open = async () => {
    stack = await createChatStack(runtime);
    server = await startWorkbench(controller, { port: 0, chat: stack });
    entry = new URL(server.url);
  };
  const close = async () => {
    try { await server?.close(); await stack?.close(); }
    finally {
      stack?.store.db.close();
      stack = undefined;
      server = undefined;
    }
  };
  t.after(async () => {
    try { await close(); }
    finally { globalThis.fetch = originalFetch; rmSync(scratch, { recursive: true, force: true, maxRetries: 5 }); }
  });
  const key = () => new URLSearchParams(entry.hash.slice(1)).get('key');
  function offlineLedger(operation: (db: DatabaseSync) => void) {
    assert.equal(stack, undefined);
    const db = new DatabaseSync(join(runtime, 'automation.sqlite'));
    try { operation(db); }
    finally { db.close(); }
  }
  async function http(path: string, method = 'GET', body?: unknown, headers: Record<string, string | null> = {}) {
    const merged = new Headers({ authorization: `Bearer ${key()}` });
    if (method !== 'GET') { merged.set('origin', entry.origin); merged.set('content-type', 'application/json'); }
    for (const [name, value] of Object.entries(headers)) value === null ? merged.delete(name) : merged.set(name, value);
    return fetch(new URL(path, entry), { method, headers: merged, body: body === undefined ? undefined : JSON.stringify(body) });
  }
  async function request(path: string, status = 200, method = 'GET', body?: unknown, headers?: Record<string, string | null>) {
    const res = await http(path, method, body, headers);
    const text = await res.text();
    assert.equal(res.status, status, text);
    return JSON.parse(text);
  }
  async function waitFor<T>(probe: () => Promise<T>, condition: (result: T) => boolean) {
    for (let attempt = 0; attempt < 40; attempt++) {
      const result = await probe();
      if (condition(result)) return result;
      await setTimeout(100);
    }
    throw new Error('Timed out waiting for automation state');
  }
  type Overview = ReturnType<ReturnType<typeof createWorkbenchAutomation>['overview']>;
  const overview = (): Promise<Overview> => request(api);
  const create = () => request('/api/chat/conversations', 200, 'POST', { project });
  const draft = { id: 'local-note', enabled: true, trigger: { source: 'workbench', type: 'conversation.created', equals: {} },
    target: { project: 'local', role: 'operator', tier: 'T1', prompt: 'Original approved note' },
    coalesceSeconds: 30, approvalActions: ['local.record'], hopLimit: 0 };
  const body = { expected: null, draft };
  const preview = (body: unknown, status = 200) => request(`${api}/rules/dry-run`, status, 'POST', body);
  const save = (body: unknown, status = 200) => request(`${api}/rules/${draft.id}`, status, 'PUT', body);

  await open();
  await request(api, 401, 'GET', undefined, { authorization: null });
  await request(api, 403, 'GET', undefined, { origin: 'http://external.invalid' });
  await request(`${api}/rules/${draft.id}`, 403, 'PUT', body, { origin: 'http://external.invalid' });
  await request(`${api}/rules/${draft.id}`, 405, 'POST', body);
  await request(`${api}/events`, 404, 'POST', { source: 'external' });
  await request('/api/chat/why/invalid', 400);
  assert.equal((await http('/automation.js')).status, 200);
  const first = await create();
  const initial = await waitFor(overview, result => result.events.length === 1);
  assert.equal(initial.events[0].status, 'unmatched');
  const projectScope = `${api}?scope=project&conversationId=${first.id}`;
  const firstScope = `${api}?scope=session&conversationId=${first.id}`;
  const firstView = await request(firstScope);
  assert.equal(firstView.events[0].sourceSessionId, first.id);
  assert.ok(firstView.events[0].projectId);
  assert.equal((await request(projectScope)).scope.projectId, firstView.events[0].projectId);
  assert.deepEqual((await request(`${api}?scope=session`)).events, []);
  await request(`${api}?scope=unknown`, 400);
  const dry = await preview(body);
  assert.equal(dry.sampleCount, 1);
  assert.deepEqual(dry.counts, { ruleHits: 1, admitted: 1, coalesced: 0 });
  await preview({ ...body, actor: 'spoofed' }, 400);
  await preview({ ...body, draft: { ...draft, target: { ...draft.target, prompt: 'x'.repeat(70_000) } } }, 413);
  await save({ ...body, draft: { ...draft, enabled: false }, previewId: dry.previewId }, 409);
  const { rule } = await save({ ...body, previewId: dry.previewId });
  await save({ ...body, previewId: dry.previewId }, 409);
  assert.equal(rule.version, 1);
  assert.equal(JSON.parse(readFileSync(join(runtime, 'automation', 'rules.json'), 'utf8')).rules[0].id, rule.id);

  const oldKey = key();
  const eventResponse = await http('/api/chat/events', 'POST', { since: stack!.bus.lastSeq });
  assert.equal(eventResponse.status, 200);
  const reader = eventResponse.body!.getReader();
  try {
    for (let i = 0; i < 5; i++) await create();
    const decoder = new TextDecoder();
    let signal = '';
    while (!signal.includes('automation_changed')) {
      const data = await reader.read();
      assert.equal(data.done, false);
      signal += decoder.decode(data.value, { stream: true });
    }
  } finally { await reader.cancel(); }
  const waiting = await waitFor(overview, result => result.events.length === 6 && result.approvals.length === 1);
  const [approval] = waiting.approvals;
  assert.equal(waiting.runs.length, 1);
  assert.deepEqual(waiting.events.slice(0, 5).map(event => event.outcomes[0].status), ['coalesced', 'coalesced', 'coalesced', 'coalesced', 'admitted']);
  assert.equal(waiting.runs[0].conversationId, null);
  assert.equal((await request(projectScope)).approvals[0].digest, approval.digest);
  assert.deepEqual((await request(firstScope)).approvals, []);
  await request(`/api/chat/why/${approval.runId}?scope=session&conversationId=${first.id}`, 404);
  const sourceScope = `${api}?scope=session&conversationId=${approval.sourceSessionId}`;
  assert.equal((await request(sourceScope)).runs[0].id, approval.runId);
  assert.equal(stack!.store.listConversations().filter(c => c.origin.startsWith('automation:')).length, 0);
  const pendingWhy = await request(`/api/chat/why/${approval.runId}`);
  assert.equal(pendingWhy.checkpointRef, approval.checkpointRef);
  assert.equal(pendingWhy.result.status, 'waiting');
  assert.equal(pendingWhy.tokens, 0);
  assert.equal(pendingWhy.cost.amount, 0);
  assert.equal(JSON.parse(pendingWhy.trigger.raw).type, 'conversation.created');
  const changed = { expected: { version: rule.version, hash: rule.hash }, draft: { ...draft,
    target: { ...draft.target, prompt: 'Later rule text' } } };
  const revised = await preview(changed);
  const second = await save({ ...changed, previewId: revised.previewId });
  assert.equal(second.rule.version, 2);
  const stalePreview = await preview({ ...changed, expected: { version: 2, hash: second.rule.hash } });
  await close();
  offlineLedger(db => db.exec(`CREATE TRIGGER fixture_interrupt_finish BEFORE INSERT ON automation_execution_outbox
    WHEN NEW.event_type = 'run.completed' BEGIN SELECT RAISE(ABORT, 'fixture interrupts execution finish'); END`));
  await open();
  await request(api, 401, 'GET', undefined, { authorization: `Bearer ${oldKey}` });
  await save({ ...changed, expected: { version: 2, hash: second.rule.hash }, previewId: stalePreview.previewId }, 409);
  assert.equal((await overview()).approvals[0].digest, approval.digest);
  const decide = (decision: string, status = 200, extra = {}, digest = approval.digest) => request(`${api}/approvals/${digest}`, status, 'POST',
    { runId: approval.runId, stepId: approval.stepId, decision, ...extra });
  await decide('approve', 400, { actor: 'workbench-owner' });
  await decide('approve', 409, {}, 'a'.repeat(64));
  await decide('approve');
  await decide('approve');
  await decide('reject', 409);

  const interrupted = await waitFor(overview, result => result.runs[0].conversationId !== null);
  assert.equal(interrupted.runs[0].state, 'resumed');
  const id = interrupted.runs[0].conversationId;
  await close();
  offlineLedger(db => db.exec('DROP TRIGGER fixture_interrupt_finish; UPDATE automation_execution_runs SET lease_until = 0'));
  await open();
  const done = await waitFor(overview, result => result.runs[0].state === 'completed');
  assert.equal(done.runs[0].conversationId, id);
  assert.equal((await request(sourceScope)).runs[0].id, approval.runId);
  assert.ok(id);
  const record = await request(`/api/chat/conversations/${id}`);
  assert.equal(record.turns.length, 1);
  assert.equal(record.turns[0].blocks[0].text, 'Original approved note');
  const canonicalWhy = await request(`/api/chat/conversations/${id}/turns/${record.turns[0].id}/why`);
  assert.equal(canonicalWhy.launch.trigger, 'automation');
  assert.equal(canonicalWhy.launch.runId, approval.runId);
  assert.equal(canonicalWhy.launch.ruleVersion, 1);
  assert.ok(canonicalWhy.launch.event.eventId);
  const completedWhy = await request(`/api/chat/why/${approval.runId}`);
  assert.deepEqual(completedWhy.evidence, canonicalWhy);
  assert.equal(completedWhy.checkpointRef, approval.checkpointRef);
  assert.equal(completedWhy.turnId, record.turns[0].id);
  assert.equal(completedWhy.sourceConversationId, approval.sourceSessionId);
  assert.equal((await request(`${api}?scope=session&conversationId=${id}`)).runs[0].turnId, record.turns[0].id);
  assert.equal((await request(`${api}?scope=project&conversationId=${id}`)).scope.projectId, firstView.events[0].projectId);

  await close();
  offlineLedger(db => {
    assert.equal(db.prepare('SELECT count(*) AS count FROM local_automation_checkpoint').get()!.count, 1);
    assert.equal(db.prepare('SELECT count(*) AS count FROM automation_execution_outbox WHERE delivered = 0').get()!.count, 0);
    db.exec('UPDATE local_automation_source SET cursor = 0; UPDATE local_automation_host SET cursor = 0; UPDATE automation_execution_outbox SET delivered = 0');
  });
  await open();
  await setTimeout(550);
  const replayed = await overview();
  assert.equal(replayed.runs.length, 1);
  assert.equal(replayed.events.length, 7);
  assert.equal(replayed.runs[0].conversationId, id);
  assert.equal(stack!.store.listTurns(id).length, 1);
  assert.equal(stack!.bus.replay(id).filter(event => event.type === 'turn_launched').length, 1);
  assert.equal(stack!.bus.since(0).filter(event => event.type === 'automation_changed').length, 0);

  await create();
  const rejection = await waitFor(overview, result => result.approvals.length === 1);
  const [denied] = rejection.approvals;
  await request(`${api}/approvals/${denied.digest}`, 200, 'POST', { runId: denied.runId, stepId: denied.stepId, decision: 'reject' });
  const reserved = { expected: null, draft: { ...draft, id: 'dry-run', enabled: false } };
  const reservedPreview = await preview(reserved);
  const reservedSaved = await request(`${api}/rules/dry-run`, 200, 'PUT', { ...reserved, previewId: reservedPreview.previewId });
  assert.equal(reservedSaved.rule.id, 'dry-run');
  const deniedWhy = await request(`/api/chat/why/${denied.runId}`);
  assert.equal(deniedWhy.result.status, 'failed');
  assert.equal(deniedWhy.conversationId, null);
  assert.equal(stack!.store.listConversations().filter(c => c.origin.startsWith('automation:')).length, 1);

  const rootRule = { ...draft, id: 'wake-root', coalesceSeconds: 0, approvalActions: [] };
  const wakeRule = (id: string, parent: string) => ({ ...rootRule, id, hopLimit: 2,
    trigger: { source: 'automation', type: 'run.completed', equals: { ruleId: parent } } });
  async function apply(next: typeof rootRule) {
    const body = { expected: null, draft: next };
    const checked = await preview(body);
    await request(`${api}/rules/${next.id}`, 200, 'PUT', { ...body, previewId: checked.previewId });
  }
  await apply(rootRule);
  await apply(wakeRule('wake-a', 'wake-b'));
  await apply({ ...wakeRule('wake-b', 'wake-a'), trigger: { source: 'automation', type: 'run.completed', equals: {} } });
  await create();
  /** This fixture creates only automation runs, which carry rule and hop metadata. */
  function wakeRuns(runs: Overview['runs']) {
    assert.ok(runs.every(run => run.kind === 'automation'));
    return runs.filter(run => run.rule.id.startsWith('wake-'));
  }
  const circuit = await waitFor(overview, result => wakeRuns(result.runs).length === 7 && result.notices.filter(notice => notice.detail === 'hop-limit').length === 3);
  const automatic = wakeRuns(circuit.runs);
  assert.ok(automatic.some(run => run.rule.id === 'wake-root' && run.state === 'completed' && run.conversationId));
  assert.ok(automatic.some(run => run.rule.id === 'wake-a' && run.state === 'completed' && run.hop === 2));
  assert.ok(automatic.some(run => run.state === 'circuit' && run.hop === 3 && !run.conversationId));
  await setTimeout(550);
  assert.deepEqual(wakeRuns((await overview()).runs).map(run => run.id), automatic.map(run => run.id));
});

test('scope filters old conversation events and normal turns before the overview limit', async t => {
  mkdirSync(root, { recursive: true });
  const scratch = mkdtempSync(join(root, 'automation-scope-'));
  const runtime = join(scratch, 'runtime');
  const store = openChatStore(runtime);
  const projects = projectStore(store.db);
  const left = projects.insert({ path: join(scratch, 'left') });
  const right = projects.insert({ path: join(scratch, 'right') });
  const bus = createEventBus({ runtime, db: store.db, origin: id => store.getConversation(id)?.origin });
  const service = createWorkbenchAutomation(runtime, store, bus);
  t.after(() => {
    service.close();
    store.db.close();
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
  });
  const stamp = (offset: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, offset)).toISOString();
  function seed(n: number, project: string, archived = false) {
    const at = stamp(n);
    const conversation: Conversation = { id: `scope-session-${n}`, title: `Session ${n}`, project, origin: 'user', modelId: null,
      mode: 'chat', permission: 'ask', thinking: 'off', pinned: false, archived, createdAt: at, updatedAt: at, lastStatus: 'idle', unread: false };
    const turn: Turn = { id: `scope-turn-${n}`, conversationId: conversation.id, userText: 'local fixture', attachments: [], modelId: null,
      status: n === 1 ? 'running' : 'done', usage: null, startedAt: at, endedAt: n === 1 ? null : at, undone: false,
      blocks: n === 1 ? [{ kind: 'approval', id: 'block-1', approvalId: 'ask-1', toolName: 'powershell', summary: 'fixture', decision: 'pending' },
        { kind: 'subagent', id: 'block-2', agentId: 'agent-1', agentType: 'verify', description: 'fixture', status: 'completed',
          verdict: 'PASS', summary: 'fixture', modelId: null, childTurns: [] }] : [],
      verification: n === 1 ? { state: 'passed', checks: [] } : undefined };
    store.saveConversation(conversation);
    store.saveTurn(turn);
    bus.emit({ type: 'conversation', conversation, created: true });
    return { conversation, turn };
  }
  const one = seed(1, left.path);
  const two = seed(2, join(scratch, 'left-worktree'), true);
  store.db.exec('CREATE TABLE worktrees (conversationId TEXT, path TEXT, repoRoot TEXT)');
  store.db.prepare('INSERT INTO worktrees VALUES (?, ?, ?)').run(two.conversation.id, two.conversation.project, left.path);
  const orphan = seed(3, join(scratch, 'unregistered'));
  const others = Array.from({ length: 52 }, (_, i) => seed(i + 4, right.path));
  const overview = (ctx?: Parameters<typeof service.overview>[1]) => service.overview(automationOperator, ctx);
  let worldwide = overview();
  for (let i = 0; i < 20 && !worldwide.events.some(event => event.sourceSessionId === others.at(-1)!.conversation.id); i++) {
    await setTimeout(100);
    worldwide = overview();
  }
  assert.equal(worldwide.runs.length, 50);
  assert.equal(worldwide.events.length, 50);
  assert.ok(worldwide.events.every(event => event.projectId === right.id));
  const project = overview({ scope: 'project', projectId: left.id });
  assert.deepEqual(project.runs.map(run => run.id), [two.turn.id, one.turn.id]);
  assert.deepEqual(project.events.map(event => event.sourceSessionId), [two.conversation.id, one.conversation.id]);
  assert.equal(project.chatApprovals[0].turnId, one.turn.id);
  const session = overview({ scope: 'session', conversationId: one.conversation.id });
  assert.equal(session.runs.length, 1);
  const [run] = session.runs;
  assert.equal(run.kind, 'chat');
  if (run.kind !== 'chat') throw new Error('Expected normal chat projection');
  assert.equal(run.state, 'waiting');
  assert.equal(run.agents[0].verdict, 'PASS');
  assert.equal(run.verification, 'passed');
  assert.equal(session.events[0].subject, 'local-workspace');
  const unlinked = overview({ scope: 'session', conversationId: orphan.conversation.id });
  assert.equal(unlinked.events[0].projectId, null);
  assert.equal(unlinked.events[0].sourceSessionId, orphan.conversation.id);
  assert.deepEqual(overview({ scope: 'project', conversationId: orphan.conversation.id }).runs, []);
});
