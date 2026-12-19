'use strict';
/* Workbench scripts that behave differently inside the desktop shell, run in a minimal fake browser. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const workbench = path.join(__dirname, '..', '..', 'workbench');
const source = (name) => fs.readFileSync(path.join(workbench, name), 'utf8');

function fakeStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => { data.set(k, String(v)); },
    removeItem: (k) => { data.delete(k); },
  };
}

function browser({ hash = '', desktop = null, session = {} } = {}) {
  const listeners = new Map();
  const sessionStorage = fakeStorage(session);
  const location = { hash, pathname: '/', search: '', reloads: 0, reload() { this.reloads += 1; } };
  const history = { replaceState(_s, _t, url) { const i = url.indexOf('#'); location.hash = i >= 0 ? url.slice(i) : ''; } };
  const window = {
    location, history, sessionStorage,
    addEventListener: (type, fn) => listeners.set(type, fn),
    dispatch: (type, detail) => listeners.get(type) && listeners.get(type)({ detail }),
  };
  if (desktop) window.harnessDesktop = desktop;
  window.window = window;
  const document = { getElementById: () => null };
  const context = vm.createContext({ window, document, location, history, sessionStorage, setTimeout, clearTimeout, console, Date, JSON, Map, Set, Math, Number, String, Array, URLSearchParams, decodeURIComponent, encodeURIComponent });
  return { window, context, sessionStorage, location };
}

test('in the browser the capability key is kept in sessionStorage across reloads', () => {
  const b = browser({ hash: '#key=abc' });
  vm.runInContext(source('api.js'), b.context);
  assert.equal(b.window.H.key(), 'abc');
  assert.equal(b.sessionStorage.getItem('capabilityKey'), 'abc');
  assert.equal(b.location.hash, '');
  const again = browser({ session: { capabilityKey: 'abc' } });
  vm.runInContext(source('api.js'), again.context);
  assert.equal(again.window.H.key(), 'abc');
});

test('in the desktop shell the capability key stays in memory only', () => {
  const desktop = { isDesktop: true, sessionKey: () => 's/ecret', notify() {}, onOpenConversation() {} };
  const b = browser({ desktop, session: { capabilityKey: 'stale' } });
  vm.runInContext(source('api.js'), b.context);
  assert.equal(b.window.H.key(), 's/ecret');
  assert.equal(b.sessionStorage.getItem('capabilityKey'), null, 'a key left by an older version is removed too');
  assert.equal(b.location.hash, '');
  b.window.H.reload();
  assert.equal(b.location.reloads, 1);
  assert.equal(b.location.hash, '', 'reload keeps the fragment empty');
  const noHash = browser({ desktop, session: { capabilityKey: 'stale' } });
  vm.runInContext(source('api.js'), noHash.context);
  assert.equal(noHash.window.H.key(), 's/ecret', 'a new document reacquires its session from the shell');
  assert.equal(noHash.sessionStorage.getItem('capabilityKey'), null);
});

function bridge(session = {}) {
  const notes = [];
  const desktop = { isDesktop: true, notify: (n) => notes.push(n), onOpenConversation() {}, onNewConversation() {} };
  const b = browser({ desktop, session });
  b.window.H = { state: { convs: new Map([['c1', { id: 'c1', title: '会话', lastStatus: 'awaiting-approval' }]]) } };
  vm.runInContext(source('desktop-bridge.js'), b.context);
  return { ...b, notes };
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('turns that ended before the page loaded are not notified again after a reload', async () => {
  const before = new Date(Date.now() - 5000).toISOString();
  const b = bridge();
  await wait(5);
  b.window.dispatch('harness:event', { type: 'turn', turn: { id: 't-old', conversationId: 'c1', status: 'done', endedAt: before, blocks: [] } });
  assert.equal(b.notes.length, 0);
  b.window.dispatch('harness:event', { type: 'turn', turn: { id: 't-new', conversationId: 'c1', status: 'done', endedAt: new Date().toISOString(), blocks: [] } });
  assert.equal(b.notes.length, 1);
  b.window.dispatch('harness:event', { type: 'turn', turn: { id: 't-new', conversationId: 'c1', status: 'done', endedAt: new Date().toISOString(), blocks: [] } });
  assert.equal(b.notes.length, 1);
});

test('an approval is notified once even across page reloads', async () => {
  const pending = { type: 'block', conversationId: 'c1', block: { kind: 'approval', approvalId: 'ap-1', decision: 'pending', toolName: 'bash', summary: 'ls' } };
  const first = bridge();
  first.window.dispatch('harness:event', pending);
  await wait(700);
  assert.equal(first.notes.length, 1);
  const stored = first.sessionStorage.getItem('harness:notifiedApprovals');
  assert.deepEqual(JSON.parse(stored), ['ap-1']);
  const reloaded = bridge({ 'harness:notifiedApprovals': stored });
  reloaded.window.dispatch('harness:event', pending);
  await wait(700);
  assert.equal(reloaded.notes.length, 0);
});

/** Use the same current-conversation snapshot that the Workbench keeps after bootstrap or a stream event. */
function statusBridge(decisions = [], session = {}) {
  const b = bridge(session);
  const state = b.window.H.state;
  state.settings = { features: { conversationStatus: true } };
  const conversation = state.convs.get('c1');
  conversation.lastStatus = 'awaiting-answer';
  conversation.statusView = { kind: 'awaiting-answer', decisions };
  return b;
}

/** Build the real stream block shape for a pending decision. */
function decisionBlock(kind, requestId, turnId = 'decision-turn', conversationId = 'c1') {
  const block = kind === 'approval'
    ? { kind, approvalId: requestId, decision: 'pending', toolName: 'tool', summary: '检查操作' }
    : { kind, questionId: requestId, question: '继续吗？' };
  return { type: 'block', conversationId, turnId, block };
}

test('status mode leaves completed and errored turns quiet', () => {
  const b = statusBridge();
  const endedAt = new Date().toISOString();
  for (const status of ['done', 'error']) {
    b.window.dispatch('harness:event', { type: 'turn', turn: { id: status, conversationId: 'c1', status, endedAt, blocks: [] } });
  }
  assert.equal(b.notes.length, 0);
});

test('status mode notifies both current decisions in an overlap once after 600 ms', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const turnId = 'decision-turn';
  const decisions = [{ kind: 'approval', requestId: 'a', turnId }, { kind: 'question', requestId: 'q', turnId }];
  const b = statusBridge(decisions);
  const approval = decisionBlock('approval', 'a');
  const question = decisionBlock('question', 'q');
  for (const event of [approval, question, approval, question]) b.window.dispatch('harness:event', event);
  t.mock.timers.tick(599);
  assert.equal(b.notes.length, 0);
  t.mock.timers.tick(1);
  assert.deepEqual(b.notes.map(({ title, body, conversationId }) => [title, body, conversationId]), [
    ['会话 · 等待审批', 'tool：检查操作', 'c1'],
    ['会话 · 等待回答', '继续吗？', 'c1'],
  ]);

  const reconnected = statusBridge(decisions, Object.fromEntries(b.sessionStorage.data));
  for (const event of [approval, question]) {
    b.window.dispatch('harness:event', event);
    reconnected.window.dispatch('harness:event', event);
  }
  t.mock.timers.tick(600);
  assert.equal(b.notes.length, 2);
  assert.equal(reconnected.notes.length, 0);
});

test('status mode suppresses settled, cancelled and stale decision replays', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const turnId = 'decision-turn';
  const b = statusBridge([
    { kind: 'approval', requestId: 'closed', turnId },
    { kind: 'question', requestId: 'answered', turnId },
    { kind: 'question', requestId: 'cancelled', turnId },
    { kind: 'question', requestId: 'other-turn', turnId: 'new-turn' },
    { kind: 'question', requestId: 'other-conversation', turnId },
  ]);
  const closed = decisionBlock('approval', 'closed');
  const answered = decisionBlock('question', 'answered');
  const cancelled = decisionBlock('question', 'cancelled');
  for (const event of [
    closed, { ...closed, block: { ...closed.block, decision: 'interrupted' } }, closed,
    answered, { ...answered, block: { ...answered.block, answer: '是' } }, answered,
    cancelled, { ...cancelled, block: { ...cancelled.block, cancelled: true } }, cancelled,
    decisionBlock('question', 'other-turn'),
    decisionBlock('question', 'other-conversation', turnId, 'c2'),
    decisionBlock('question', 'stale'),
  ]) b.window.dispatch('harness:event', event);
  t.mock.timers.tick(600);
  assert.equal(b.notes.length, 0);
});
