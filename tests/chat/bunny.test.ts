/** Exercise Bunny against actual project, work item, chat and audience records in SQLite. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathKey } from '../../src/platform.ts';
import { projectMemoryBindings, registerMemoryBot } from '../../src/chat/memory-grants.ts';
import { projectStore } from '../../src/chat/projects.ts';
import { createEventBus, openChatStore } from '../../src/chat/store.ts';
import type { ChatEngine, Conversation, Turn } from '../../src/chat/types.ts';
import { createWorkItems } from '../../src/chat/work-items.ts';
import { tmpRoot } from '../helpers/platform.ts';

/** Build two real projects with an approved item and separate private and group bot identities. */
async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpRoot, 'bunny-'));
  const store = openChatStore(root);
  const bus = createEventBus();
  const projects = projectStore(store.db);
  const alpha = projects.insert({ path: root });
  const beta = projects.insert({ path: join(root, 'beta') });
  const items = createWorkItems({ db: store.db, canAccessProject: () => true });
  const scope = { projectId: alpha.id, conversationId: 'desk' };
  /** Approve a real editable item without fabricating check runs. */
  function item(projectId: string) {
    const requestId = 'new-item';
    items.proposeRevision({ projectId, requestId, expectedRevision: 0, change: {
      kind: 'create', title: '核对样本', tasks: [
        { kind: 'task', id: 'task', originalText: '保留原话', doneWhen: '给出来源' },
        { kind: 'check', id: 'check', taskId: 'task', originalText: '复查来源', doneWhen: '存在且可访问' },
      ],
    } });
    return items.approveRevision({ projectId, requestId }).itemId;
  }
  const itemId = item(alpha.id);
  const otherItem = item(beta.id);
  /** Persist the same identity fields used by the engine and trusted gateway. */
  function chat(id: string, origin = 'user', project = root) {
    store.saveConversation({ id, project, origin, title: id, archived: false, lastStatus: 'idle',
      createdAt: 'now', updatedAt: 'now' } as Conversation);
  }
  chat('desk');
  chat('next');
  chat('foreign', 'user', beta.path);
  /** Register an authenticated bot under the exact v2 principal, never by using chat ID alone. */
  function bot(id: string, senderId: string, isGroup = false) {
    const identity = { channel: 'telegram', accountId: '1', project: root, chatId: '2', senderId, isGroup };
    const kind = isGroup ? 'group' : 'private';
    const digest = createHash('sha256').update(JSON.stringify(['telegram', '1', pathKey(root), kind, '2', senderId])).digest('hex');
    chat(id, 'bot:telegram:v2:' + kind + ':' + digest);
    return registerMemoryBot(store, id, identity);
  }
  const alice = bot('alice', 'a')!;
  bot('alice-next', 'a');
  bot('bob', 'b');
  bot('group', 'a', true);
  const bindings = projectMemoryBindings(store, 'desk');
  const pair = String(bindings.change(alice, true).bots.find(b => b.id === alice)!.audience);
  let allowed = true;
  const options = { store, bus, canAccessProject: () => allowed,
    engine: { async runToCompletion() { throw Error('unexpected dispatch'); } } as Pick<ChatEngine, 'runToCompletion'> };
  const { createBunny } = await import('../../src/chat/bunny.ts');
  const bunny = createBunny(options);
  t.after(() => { bunny.close(); store.db.close(); });
  return { store, bus, scope, beta, options, bunny, items, itemId, otherItem, pair, bindings, alice, root,
    deny() { allowed = false; }, createBunny };
}

test('rejects foreign items, mismatched conversations, forged audiences and revoked projects', async t => {
  const { bunny, scope, beta, itemId, otherItem, deny } = await fixture(t);
  const spaceId = bunny.createSpace({ ...scope, name: '本地' }).id;
  assert.throws(() => bunny.assign({ ...scope, spaceId, itemId: otherItem }));
  assert.throws(() => bunny.assign({ ...scope, spaceId, itemId, targetConversationId: 'foreign' }));
  assert.throws(() => bunny.library({ ...scope, projectId: beta.id }));
  assert.throws(() => bunny.createSpace({ ...scope, name: '伪造', audience: 'pair-x' }));
  assert.throws(() => bunny.assign({ ...scope, spaceId, itemId, targetConversationId: 'alice' }));
  assert.equal(bunny.library(scope).assignments.length, 0);
  deny();
  assert.throws(() => bunny.library(scope));
});

test('two Spaces persist independently and only the directed private bot can see the shared one', async t => {
  const { bunny, scope, pair, itemId, bindings, alice, options, createBunny } = await fixture(t);
  bunny.createSpace({ ...scope, name: '不公开', context: '私有材料' });
  const shared = bunny.createSpace({ ...scope, name: '共用', context: '约定的材料', audience: pair });
  const assigned = bunny.assign({ ...scope, spaceId: shared.id, itemId, targetConversationId: 'alice' });
  const remote = { ...scope, conversationId: 'alice' };
  assert.throws(() => bunny.createSpace({ ...remote, name: '冒充桌面' }));
  assert.throws(() => bunny.assign({ ...remote, itemId, spaceId: shared.id }));
  assert.throws(() => bunny.library({ ...scope, conversationId: 'group' }));
  assert.throws(() => bunny.library({ ...scope, conversationId: 'bob' }));
  const view = bunny.library(remote);
  assert.deepEqual(view.spaces.map(s => s.name), ['共用']);
  assert.equal(view.assignments[0]?.itemId, itemId);
  assert.equal(view.assignments[0]?.id, assigned.id);
  assert.doesNotMatch(JSON.stringify(view), /私有材料/);
  bunny.close();
  const reopened = createBunny(options);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.library(scope).spaces.map(s => s.name), ['不公开', '共用']);
  bindings.change(alice, false);
  assert.throws(() => reopened.library(remote));
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Input = Parameters<ChatEngine['runToCompletion']>[1];

/** Mimic the offline engine boundary: save the running snapshot before launch, then persist the terminal snapshot. */
function installRunner(f: Fixture, beforeFinish?: (turn: Turn, input: Input) => void) {
  const calls: { id: string; input: Input }[] = [];
  f.options.engine.runToCompletion = async (id, input) => {
    calls.push({ id, input });
    const turn: Turn = { id: 'turn-' + calls.length, conversationId: id, userText: input.text, access: input.access,
      attachments: [], modelId: null, status: 'running', blocks: [], startedAt: 'now', endedAt: null, usage: null, undone: false };
    f.store.saveTurn(turn);
    f.bus.emit({ type: 'turn', turn: structuredClone(turn) });
    assert.ok(input.launch);
    f.bus.emit({ type: 'turn_launched', conversationId: id, payload: { ...input.launch, turnId: turn.id } });
    turn.status = 'done';
    turn.endedAt = 'later';
    turn.blocks = [{ kind: 'text', id: 'answer', text: '来自持久轮次' + turn.id },
      { kind: 'thinking', id: 'private', text: '不可见思考', startedAt: 'now', endedAt: 'later' }];
    beforeFinish?.(turn, input);
    f.store.saveTurn(turn);
    f.bus.emit({ type: 'turn', turn: structuredClone(turn) });
    return { turn, text: '这个返回值不能当产物' };
  };
  return calls;
}

/** Keep each test focused on one accepted WorkItem revision. */
function assigned(f: Fixture) {
  const space = f.bunny.createSpace({ ...f.scope, name: '研究', context: '只读抽样' });
  const assignment = f.bunny.assign({ ...f.scope, itemId: f.itemId, spaceId: space.id });
  return { ...f.scope, assignmentId: assignment.id };
}

test('a claimed result without an engine launch, or a foreign conversation turn, never becomes an artifact', async t => {
  const f = await fixture(t);
  const request = assigned(f);
  f.options.engine.runToCompletion = async (id, input) => {
    const turn = { id: 'invented', userText: input.text, conversationId: id, status: 'done', endedAt: 'later',
      startedAt: 'now', blocks: [{ kind: 'text', text: '假结果', id: '1' }] } as Turn;
    f.store.saveTurn(turn);
    f.bus.emit({ type: 'turn', turn });
    return { turn, text: '已完成' };
  };
  await assert.rejects(f.bunny.run(request));
  assert.equal(f.bunny.library(f.scope).artifacts.length, 0);
  installRunner(f, turn => { turn.conversationId = 'foreign'; });
  await assert.rejects(f.bunny.run(request));
  assert.equal(f.bunny.library(f.scope).artifacts.length, 0);
  assert.equal(f.items.get({ ...f.scope, itemId: f.itemId })!.status, 'open');
});

test('launch event links cron output to exact IDs, leaves WorkItem open and drops invalidated evidence', async t => {
  const f = await fixture(t);
  const request = assigned(f);
  const calls = installRunner(f, () => {
    const active = f.bunny.library(f.scope).assignments[0]!;
    assert.equal(active.status, 'running');
    assert.equal(active.turnId, 'turn-1');
    assert.equal(f.bunny.library(f.scope).artifacts.length, 0);
  });
  const output = await f.bunny.run(request);
  assert.equal(calls.length, 1);
  const input = calls[0]!.input;
  assert.equal(input.launch?.triggerKind, 'cron');
  assert.ok(input.launch?.runId);
  assert.equal(input.access, 'read');
  assert.match(input.text, /保留原话/);
  assert.match(input.text, /给出来源/);
  assert.match(input.text, /只读抽样/);
  assert.equal(output.turnId, 'turn-1');
  const view = f.bunny.library(f.scope);
  assert.equal(view.assignments[0]!.status, 'review');
  assert.equal(view.assignments[0]!.itemStatus, 'open');
  assert.equal(view.artifacts.length, 1);
  assert.deepEqual(view.artifacts[0], { projectId: f.scope.projectId, conversationId: 'desk',
    itemId: f.itemId, assignmentId: request.assignmentId, spaceId: view.spaces[0]!.id,
    turnId: 'turn-1', blockId: 'answer', text: '来自持久轮次turn-1' });
  const original = f.store.getTurn('turn-1')!;
  for (const invalid of [{ hidden: true }, { withdrawnAt: 'later' }, { undone: true }, { outcome: 'unconfirmed' as const },
    { verification: { state: 'failed' as const, checks: [] } }, { status: 'incomplete' as const }, { userText: 'changed' }]) {
    f.store.saveTurn({ ...original, ...invalid });
    assert.equal(f.bunny.library(f.scope).artifacts.length, 0);
    assert.notEqual(f.bunny.library(f.scope).assignments[0]!.status, 'review');
  }
});

test('revocation during a private bot run and a stale work revision fail closed', async t => {
  const f = await fixture(t);
  const space = f.bunny.createSpace({ ...f.scope, name: '定向', audience: f.pair });
  const a = f.bunny.assign({ ...f.scope, itemId: f.itemId, spaceId: space.id, targetConversationId: 'alice' });
  const request = { ...f.scope, conversationId: 'alice', assignmentId: a.id };
  const calls = installRunner(f, () => f.bindings.change(f.alice, false));
  await assert.rejects(f.bunny.run({ ...request, conversationId: 'bob' }));
  await assert.rejects(f.bunny.run({ ...request, conversationId: 'alice-next' }));
  await assert.rejects(f.bunny.run(request));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.input.launch, { triggerKind: 'bot' });
  assert.equal(calls[0]!.input.access, 'read');
  assert.equal(f.bunny.library(f.scope).artifacts.length, 0);
  const local = assigned(f);
  const revision = { projectId: f.scope.projectId, requestId: 'update' };
  f.items.proposeRevision({ ...revision, expectedRevision: 1, change: { kind: 'revise', itemId: f.itemId, title: '变更' } });
  f.items.approveRevision(revision);
  await assert.rejects(f.bunny.run(local));
  assert.equal(calls.length, 1);
});

test('handoff rejects foreign projects, unrelated principals, blocked chats and pending runs', async t => {
  const f = await fixture(t);
  const request = assigned(f);
  for (const toConversationId of ['foreign', 'alice', 'desk', 'missing']) {
    assert.throws(() => f.bunny.handoff({ ...request, toConversationId }));
  }
  const next = f.store.getConversation('next')!;
  f.store.saveConversation({ ...next, lastStatus: 'awaiting-approval' });
  assert.throws(() => f.bunny.handoff({ ...request, toConversationId: 'next' }));
  f.store.saveConversation(next);
  const calls = installRunner(f);
  const execute = f.options.engine.runToCompletion;
  const gate = Promise.withResolvers<void>();
  f.options.engine.runToCompletion = async (id, input) => { await gate.promise; return execute(id, input); };
  const pending = f.bunny.run(request);
  await assert.rejects(f.bunny.run(request));
  assert.throws(() => f.bunny.handoff({ ...request, toConversationId: 'next' }));
  gate.resolve();
  await pending;
  assert.equal(calls.length, 1);
  assert.equal(f.bunny.library(f.scope).assignments[0]!.conversationId, 'desk');
});

test('handoff survives SQLite reopen and resumes only the assignment and its verified source block', async t => {
  const f = await fixture(t);
  const request = assigned(f);
  const calls = installRunner(f);
  await f.bunny.run(request);
  f.bunny.handoff({ ...request, toConversationId: 'next', note: '继续比对第二组' });
  await assert.rejects(f.bunny.run(request));
  f.bunny.close();
  const store = openChatStore(f.root);
  const reopened = f.createBunny({ ...f.options, store });
  t.after(() => { reopened.close(); store.db.close(); });
  assert.equal(calls.length, 1);
  const next = { ...request, conversationId: 'next' };
  const restored = reopened.library(next);
  assert.equal(restored.assignments[0]!.conversationId, 'next');
  assert.equal(restored.assignments[0]!.handoff?.fromConversationId, 'desk');
  assert.equal(restored.assignments[0]!.handoff?.turnId, 'turn-1');
  assert.equal(restored.artifacts[0]!.conversationId, 'desk');
  await reopened.run(next);
  assert.equal(calls[1]!.id, 'next');
  assert.match(calls[1]!.input.text, /继续比对第二组/);
  assert.match(calls[1]!.input.text, /来自持久轮次turn-1/);
  assert.doesNotMatch(calls[1]!.input.text, /不可见思考|这个返回值/);
  assert.deepEqual(reopened.library(next).artifacts.map(row => [row.conversationId, row.turnId]),
    [['desk', 'turn-1'], ['next', 'turn-2']]);
});

test('a revoked or withdrawn source cannot silently become the next chat context', async t => {
  const f = await fixture(t);
  const request = assigned(f);
  const calls = installRunner(f);
  await f.bunny.run(request);
  f.bunny.handoff({ ...request, toConversationId: 'next' });
  f.store.saveTurn({ ...f.store.getTurn('turn-1')!, withdrawnAt: 'later' });
  await assert.rejects(f.bunny.run({ ...request, conversationId: 'next' }));
  assert.equal(calls.length, 1);
});

test('host resolves IM project from attested chat only and returns an awaitable background receipt', async t => {
  const f = await fixture(t);
  assert.throws(() => f.bunny.botScope('desk'), /Bunny/);
  assert.throws(() => f.bunny.botScope('group'), /Bunny/);
  assert.deepEqual(f.bunny.botScope('alice'), { ...f.scope, conversationId: 'alice' });
  const calls = installRunner(f);
  const job = f.bunny.start(assigned(f));
  assert.equal(job.runId, calls[0]!.input.launch?.runId);
  assert.equal((await job.result).turnId, 'turn-1');
});

test('a newly approved private revision does not flow through an older bot assignment', async t => {
  const f = await fixture(t);
  const remote = { ...f.scope, conversationId: 'alice' };
  const space = f.bunny.createSpace({ ...f.scope, name: '共享', audience: f.pair });
  const a = f.bunny.assign({ ...f.scope, itemId: f.itemId, spaceId: space.id, targetConversationId: 'alice' });
  const revision = { projectId: f.scope.projectId, requestId: 'new-private-revision' };
  f.items.proposeRevision({ ...revision, expectedRevision: 1,
    change: { kind: 'revise', itemId: f.itemId, title: '新私有标题' } });
  f.items.approveRevision(revision);
  assert.doesNotMatch(JSON.stringify(f.bunny.library(remote)), /新私有标题/);
  assert.equal(f.bunny.library(f.scope).assignments[0]!.stale, true);
  await assert.rejects(f.bunny.run({ ...remote, assignmentId: a.id }), /Bunny/);
});

test('a denial, a pending approval or failed verification cannot turn a textual success into a deliverable', async t => {
  const f = await fixture(t);
  const request = assigned(f);
  let mode = 'denied';
  installRunner(f, turn => {
    if (mode === 'denied') turn.blocks.push({ kind: 'tool', id: 'tool', name: 'write', args: {},
      status: 'denied', result: '', startedAt: 'now', endedAt: 'later' });
    if (mode === 'pending') turn.blocks.push({ kind: 'approval', id: 'card', approvalId: 'nonce',
      toolName: 'write', summary: 'pending', decision: 'pending' });
    if (mode === 'unverified') turn.verification = { state: 'unverified', checks: [] };
  });
  for (mode of ['denied', 'pending', 'unverified']) {
    await assert.rejects(f.bunny.run(request), /Bunny/);
    assert.equal(f.bunny.library(f.scope).artifacts.length, 0);
    assert.equal(f.bunny.library(f.scope).assignments[0]!.status, 'failed');
  }
});
