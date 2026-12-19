/** Check delivery against real file bytes and SQLite checkpoints at the tool receipt boundary. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { deliverySpec, trackDelivery } from '../../src/chat/delivery-checkpoint.ts';
import type { Requirement } from '../../src/chat/requirements-ledger.ts';
import { serializeSteerQueue, steerQueueKey } from '../../src/chat/steer-queue.ts';
import { openChatStore } from '../../src/chat/store.ts';
import type { Turn, TurnBlock } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';

/** Use the same tool start/end projection as the main session, with no model or tool executor. */
function fixture(t: TestContext, text: string, existing = false) {
  const root = mkdtempSync(join(tmpRoot, 'delivery-pause-'));
  const project = join(root, 'project'), runtime = join(root, 'runtime');
  mkdirSync(project);
  const path = 'note.txt', file = join(project, path);
  if (existing) writeFileSync(file, 'old');
  const store = openChatStore(runtime);
  t.after(() => store.db.close());
  const now = new Date().toISOString();
  const turn: Turn = { id: 'turn', conversationId: 'chat', access: 'edit', userText: text, attachments: [],
    messages: [{ id: 'turn', kind: 'initial', text, attachments: [] }], status: 'running', blocks: [],
    startedAt: now, endedAt: null, modelId: null, usage: null, undone: false };
  const requirements: Requirement[] = [{ id: 'task', turnId: turn.id, sourceMessageId: turn.id, text, quote: text,
    revision: 1, status: 'open', evidence: '', createdAt: now, updatedAt: now }];
  const context = { project, runtime, store, turn, resume: false, requirements: () => requirements,
    permission: () => 'auto-edit' as const, protectedRoots: () => [] };
  const track = (resume = false) => trackDelivery({ ...context, resume }, deliverySpec(text));
  const tracker = track();
  function start(name = 'write', args: unknown = { path }) {
    const id = String(turn.blocks.length);
    const block: Extract<TurnBlock, { kind: 'tool' }> = { kind: 'tool', id: 'tool:' + id, name, args,
      status: 'running', result: '', startedAt: now, endedAt: null };
    turn.blocks.push(block);
    tracker!.observe(id, true);
    return (status: 'done' | 'error' | 'denied' = 'done') => {
      if (status === 'done' && (name === 'write' || name === 'edit')) writeFileSync(file, 'new-' + id);
      block.status = status;
      block.endedAt = now;
      tracker!.observe(id, false);
    };
  }
  /** Mirror the appended message, queue and requirement recorded by an accepted manual steer. */
  function steer(value = '沿用原约束', withdrawn = false) {
    const entry = { id: 'extra', text: value, attachments: [], kind: 'steer' as const };
    turn.messages!.push(entry);
    requirements.push({ ...requirements[0]!, id: 'extra-task', sourceMessageId: entry.id, text: value, quote: value });
    store.setState(steerQueueKey(turn.conversationId), serializeSteerQueue([{ ...entry, turnId: turn.id,
      conversationId: turn.conversationId, submittedAt: now, mode: 'steer', while: 'approval',
      status: withdrawn ? 'withdrawn' : 'delivered' }]));
  }
  return { tracker, track, start, file, turn, requirements, steer };
}

test('a plain single-target write accepts only this turn’s successful write and unchanged final bytes', t => {
  for (const text of ['写入 note.txt', 'Please write `note.txt`.']) {
    const f = fixture(t, text);
    assert.ok(f.tracker);
    assert.equal(f.tracker.verify().blocked, true);
    assert.equal(f.tracker.allowSupplement('write', { path: 'note.txt' }), false);
    f.start()();
    assert.deepEqual(f.tracker.verify().missing, []);
    assert.equal(f.tracker.allowSupplement('write', { path: 'note.txt' }), false);
    assert.deepEqual(f.track(true)!.verify().missing, []);
    writeFileSync(f.file, 'external');
    assert.ok(f.tracker.verify().missing.length);
  }
});

test('creation and edit conflicts, failed calls, outside writes and multiple targets stay unconfirmed', t => {
  for (const [text, existing] of [['新建 note.txt', true], ['修改 note.txt', false], ['edit note.txt', false],
    ['修改并写入 note.txt', false], ['写入已有文件note.txt', false], ['写入 note.txt 和 other.txt', false]] as const) {
    const f = fixture(t, text, existing);
    f.start()();
    assert.ok(f.tracker!.verify().missing.some(item => item.includes('note.txt')), text);
  }
  for (const result of ['error', 'denied', 'edit', 'external'] as const) {
    const f = fixture(t, '写入 note.txt');
    if (result === 'edit') f.start('edit')();
    else {
      if (result !== 'external') f.start()(result);
      writeFileSync(f.file, 'external');
    }
    assert.ok(f.tracker!.verify().missing.length, result);
  }
});

test('the first write after a scope-preserving steer seals the new revision and survives reopening', t => {
  const f = fixture(t, '写入 note.txt');
  const tracker = f.tracker!;
  const initial = tracker.state.inputDigest;
  const finish = f.start();
  f.steer();
  assert.equal(tracker.state.inputDigest, initial);
  finish();
  assert.notEqual(tracker.state.inputDigest, initial);
  assert.deepEqual(tracker.verify().missing, []);
  const saved = f.track(true)!;
  assert.equal(saved.state.inputDigest, tracker.state.inputDigest);
  assert.equal(saved.state.revision, 2);
  assert.deepEqual(saved.verify().missing, []);
  assert.equal(saved.allowSupplement('write', { path: 'note.txt' }), false);
  assert.doesNotMatch(JSON.stringify(saved.state), /沿用|note\.txt/);
});

test('extra instructions, withdrawal, changed messages, attachments and revised requirements cannot rebind', t => {
  const instructions = ['保持文件内容不变，另建 more.txt', '沿用原约束并修改行为', '改为 other.txt', '取消写入'];
  for (const change of [...instructions, '撤回', '改原文', '改任务', '原附件', '新附件', '改需求', '撤销需求',
    '排队', '副作用未知', '续写', '旧追问', '失败']) {
    const f = fixture(t, '新建 note.txt');
    const tracker = f.tracker!;
    const initial = tracker.state.inputDigest;
    const finish = f.start();
    f.steer(instructions.includes(change) ? change : '保持原内容不变', change === '撤回');
    if (change === '改原文') f.turn.messages![0]!.text = '新建 other.txt';
    if (change === '改任务') f.turn.userText = '新建 other.txt';
    if (change === '原附件') f.turn.attachments.push({ kind: 'file', path: 'other.txt' });
    if (change === '新附件') f.turn.messages![1]!.attachments.push({ kind: 'file', path: 'other.txt' });
    if (change === '改需求') f.requirements[0]!.revision = 2;
    if (change === '撤销需求') f.requirements[0]!.status = 'dropped-by-user';
    if (change === '排队') f.turn.messages![1]!.kind = 'followUp';
    if (change === '副作用未知') f.turn.outcome = 'unconfirmed';
    if (change === '续写') tracker.state.attempts++;
    if (change === '旧追问') tracker.state.legacyFollowUp = true;
    finish(change === '失败' ? 'error' : 'done');
    assert.equal(tracker.state.inputDigest, initial, change);
    assert.ok(tracker.verify().missing.length, change);
  }
});

test('old writes, old or pending checks and unfinished tools prevent switching evidence revisions', t => {
  for (const prior of ['write', 'checked', 'checking', 'tool']) {
    const f = fixture(t, '新建 note.txt。运行 node --test note.txt');
    const tracker = f.tracker!;
    const initial = tracker.state.inputDigest;
    if (prior === 'write') f.start()();
    else if (prior === 'tool') f.start('edit', { path: 'other.txt' });
    else {
      const check = f.start('powershell', { command: 'node --test note.txt' });
      if (prior === 'checked') check();
    }
    f.steer();
    f.start()();
    assert.equal(tracker.state.inputDigest, initial, prior);
    assert.match(tracker.verify().missing.join(' '), /修订/, prior);
  }
});

test('a complete JSON handoff is reference data, including escaped file lists and historical requests', t => {
  const handoff = { task: 'Edit file\nowned.txt and writer-after\noutside.txt', history: '修改 note.txt' };
  for (const text of [JSON.stringify(handoff), JSON.stringify(['新建 note.txt', handoff], null, 2)]) {
    const input = ' \n' + text + '\n';
    const f = fixture(t, input);
    assert.equal(f.tracker, undefined);
    assert.equal(f.turn.userText, input);
    assert.equal(f.turn.messages![0]!.text, input);
  }
});

test('outer tasks, incomplete JSON and top-level strings keep their file checks', t => {
  const document = JSON.stringify({ task: 'Edit history.txt' });
  for (const text of [document + '\n新建 note.txt', '新建 note.txt。\n' + document,
    '{"task":"修改 note.txt"', JSON.stringify('修改 note.txt')]) {
    const f = fixture(t, text);
    assert.ok(f.tracker?.verify().missing.some(reason => reason.includes('note.txt')), text);
  }
});
