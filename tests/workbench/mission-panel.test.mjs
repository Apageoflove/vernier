/** Exercise Workbench mission scopes and authenticated SSE without a browser profile or network. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setImmediate as tick } from 'node:timers/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = filename => readFileSync(new URL(`../../workbench/${filename}`, import.meta.url), 'utf8');
const normalized = value => JSON.parse(JSON.stringify(value));
const cursor = (scope, watermark, generation = 'host') => ({ generation, scope, watermark });

test('tagged SSE drops an event cut off before the blank line and resumes from the last complete cursor', async () => {
  const globalEvents = [];
  const requests = [];
  const retries = [];
  const received = [];
  let streamCursor = null;
  let nextTimer = 0;
  const window = { dispatchEvent: event => globalEvents.push(event.type) };
  const first = { kind: 'snapshot', cursor: cursor('server-scope', 18), rows: [] };
  const interrupted = { kind: 'delta', cursor: cursor('server-scope', 19), rows: [] };
  const encoder = new TextEncoder();
  const interruptedLine = encoder.encode('data: ' + JSON.stringify(interrupted) + '\r\n');
  runInNewContext(source('api.js'), {
    window, location: { hash: '#key=offline', pathname: '/' }, history: { replaceState() {} },
    sessionStorage: { setItem() {} }, AbortController, TextDecoder, Event,
    setTimeout(callback) { const id = ++nextTimer; retries.push({ id, callback }); return id; },
    clearTimeout(id) { const retry = retries.find(entry => entry.id === id); if (retry) retry.callback = null; },
    async fetch(path, init) {
      requests.push({ path, init });
      if (path.endsWith('/actions')) return Response.json({ status: 'applied' });
      return new Response(new ReadableStream({
        start(controller) {
          if (requests.length === 1) {
            controller.enqueue(encoder.encode('data: ' + JSON.stringify(first) + '\r\n\r\n'));
            controller.enqueue(interruptedLine);
            controller.close();
          } else {
            if (requests.length === 2) {
              controller.enqueue(interruptedLine);
              controller.enqueue(encoder.encode('\r\n'));
            }
            init.signal.addEventListener('abort', () => controller.close(), { once: true });
          }
        },
      }));
    },
  });
  const handle = window.H.openEvents({
    getBody: () => ({ since: { mission: { scope: 'all' }, cursor: streamCursor } }),
    announce: false, onState() {}, onEvent(event) { received.push(normalized(event)); streamCursor = event.cursor; },
  });
  await tick();
  assert.deepEqual(received, [first]);
  assert.equal(requests[0].init.headers.Authorization, 'Bearer offline');
  assert.deepEqual(JSON.parse(requests[0].init.body), { since: { mission: { scope: 'all' }, cursor: null } });
  retries[0].callback();
  await tick();
  assert.deepEqual(JSON.parse(requests[1].init.body), { since: { mission: { scope: 'all' }, cursor: first.cursor } });
  assert.deepEqual(received, [first, interrupted]);
  assert.deepEqual(globalEvents, []);
  handle.stop();
  assert.equal(requests[1].init.signal.aborted, true);
  const main = window.H.openEvents({ since: () => 7, onState() {}, onEvent() {} });
  await tick();
  assert.deepEqual(globalEvents, ['harness:stream-open']);
  assert.deepEqual(JSON.parse(requests[2].init.body), { since: 7 });
  main.stop();
  const result = await window.H.api.missionAct({ scope: 'all' }, hostCard);
  assert.equal(result.status, 'applied');
  assert.equal(requests[3].path, '/api/chat/mission-control/actions');
  assert.deepEqual(JSON.parse(requests[3].init.body), { scope: { scope: 'all' }, command: hostCard });
});

/** Model only the DOM operations needed by the automation page. */
function dashboard() {
  const document = { hidden: false, activeElement: null };
  function element(tag, props = {}, ...children) {
    const listeners = new Map();
    const node = { tag, props, dataset: props.dataset ?? {}, children: [], value: props.value, textContent: props.text ?? '',
      addEventListener(type, listener) { listeners.set(type, listener); },
      fire(type, event = {}) { return (listeners.get(type) ?? props[`on${type}`])?.({ target: this, preventDefault() {}, ...event }); },
      append(...nodes) { for (const child of nodes.flat(Infinity).filter(Boolean)) this.insertBefore(child, null); },
      replaceChildren(...nodes) { for (const child of [...this.children]) child.remove(); this.append(...nodes); },
      insertBefore(child, before) {
        if (child === before) return;
        child.remove();
        this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, child);
        child.parent = this;
      },
      remove() {
        if (!this.parent) return;
        if (this.contains(document.activeElement)) document.activeElement = null;
        this.parent.children.splice(this.parent.children.indexOf(this), 1);
        this.parent = null;
      },
      contains(candidate) { return this === candidate || this.children.some(child => child.contains(candidate)); },
      querySelector(name) { return this.children.find(child => child.tag === name); },
      querySelectorAll() { return findAll(this, child => child.dataset.missionFocus); },
      setAttribute(name, value) { this.props[name] = value; }, removeAttribute(name) { delete this.props[name]; },
      after() {}, focus() { document.activeElement = this; },
    };
    node.append(...children);
    return node;
  }
  const nodes = new Map(['automation-tab', 'chat-tab', 'automation-view', 'chat-view', 'center', 'btn-control-center'].map(id => [id, element('div', { id })]));
  const view = nodes.get('automation-view');
  view.hidden = true;
  Object.assign(document, element('document'), { getElementById: id => nodes.get(id) });
  const streams = [];
  const actions = [];
  const H = {
    h: element, composer: { dismissPopups() {} }, layout: { closeNarrowLeft() {} },
    state: { currentId: 'session-a', selectedProject: 'alpha', convs: new Map([['session-a', { project: 'alpha' }]]) },
    runWhy: { facts: () => null, metrics: () => '', mount: () => ({ reset() {} }) },
    automationRules: () => ({ update() {} }),
    openEvents(options) { const stream = { ...options, stopped: false }; streams.push(stream); return { stop() { stream.stopped = true; } }; },
    api: {
      async automationOverview() { return { rules: [], approvals: [], runs: [], events: [], notices: [], asOf: 1 }; },
      missionAct(scope, command) {
        return new Promise((resolve, reject) => actions.push({ scope: normalized(scope), command: normalized(command), resolve, reject }));
      },
    },
  };
  runInNewContext(source('automation.js'), { document, window: { H, addEventListener() {} }, URLSearchParams, crypto: { randomUUID } });
  return { document, view, streams, actions, nodes, H, byText: text => findAll(view, node => node.textContent === text)[0] };
}

/** Collect matches in page order. */
function findAll(node, predicate) {
  return [...(predicate(node) ? [node] : []), ...node.children.flatMap(child => findAll(child, predicate))];
}

const hostCard = { action: 'approve', conversationId: 'session-a', turnId: 'waiting', resourceId: 'approval-1', expectedVersion: 'a'.repeat(64) };
const steerCard = { ...hostCard, action: 'steer', resourceId: 'waiting' };
const row = (id, waiting, controls = []) => ({ id, turnId: id, conversationId: 'session-a', title: `Row ${id}`,
  state: waiting ? 'waiting' : 'running', waiting, updatedAt: waiting ? 1 : 2, controls, approvals: [], questions: [], tools: [] });

/** Match the production SSE envelope, including sparse per-session updates in a merged interval. */
function frame(kind, watermark, rows, extra = {}) {
  return { kind, schemaVersion: 1, eventId: randomUUID(), fromSeq: kind === 'snapshot' ? 0 : watermark,
    toSeq: watermark, cursor: { ...cursor('all', watermark), aclVersion: 'acl1' },
    rows: rows.map(r => ({ rowVersion: watermark, sessionId: r.conversationId, ...r })), ...extra };
}

test('a broken live interval, wrong session or mixed pages retires controls and requests a complete snapshot', () => {
  for (const change of [
    {fromSeq: 7}, {toSeq: 6}, {schemaVersion: 2}, {eventId: ''},
    {rows:[{...row('old',true),sessionId:'session-a',rowVersion: 4}]},
    {rows:[{...row('other',true),sessionId:'session-b',rowVersion: 5}]},
    {chunk:{index:1,total:2}}, {cursor:{ ...cursor('all',5),aclVersion:'acl2' }},
  ]) {
    const ui = dashboard();
    ui.nodes.get('btn-control-center').fire('click');
    const first = ui.streams.at(-1);
    first.onEvent(frame('snapshot',4,[row('waiting',true,[steerCard])]));
    assert.ok(ui.byText('Row waiting'));
    first.onEvent(frame('delta',5,[row('new',true)],change));
    assert.equal(first.stopped,true,JSON.stringify(change));
    assert.equal(ui.byText('Row waiting'),undefined);
    assert.equal(ui.byText('Row new'),undefined);
    const next = ui.streams.at(-1);
    assert.notEqual(first,next);
    assert.equal(next.getBody().since.cursor,null);
    first.onEvent(frame('snapshot',6,[row('retired',true)]));
    assert.equal(ui.byText('Row retired'),undefined);
    next.onEvent(frame('snapshot',7,[row('current',false)]));
    next.onEvent(frame('delta',10,[{...row('advanced',false),rowVersion:8}],{fromSeq:8}));
    assert.ok(ui.byText('Row advanced'));
    next.onEvent(frame('delta',10,[row('duplicate',true)]));
    assert.ok(ui.byText('Row advanced'));
    assert.equal(next.stopped,false);
  }
});

test('two snapshot revisions at the same watermark cannot be spliced together', () => {
  const ui = dashboard();
  ui.nodes.get('btn-control-center').fire('click');
  const stream = ui.streams.at(-1);
  stream.onEvent(frame('snapshot',2,[row('cached',true)]));
  stream.onEvent(frame('snapshot',4,[row('wrong',true)],{chunk:{index:0,total:2}}));
  stream.onEvent(frame('snapshot',4,[{...row('foreign',true),conversationId:'session-b'}],{chunk:{index:1,total:2}}));
  assert.equal(ui.byText('Row wrong'),undefined);
  assert.equal(ui.byText('Row foreign'),undefined);
  assert.equal(stream.stopped,true);
});

test('sidebar opens a live cross-project cockpit, with atomic pages, stable steering and scoped search', () => {
  const ui = dashboard();
  ui.nodes.get('btn-control-center').fire('click');
  const stream = ui.streams.at(-1);
  assert.ok(stream);
  assert.deepEqual(normalized(stream.getBody().since), { mission: { scope: 'all' }, cursor: null, live: true });
  const a = { ...row('waiting', true, [steerCard]), phase: 'awaiting_answer', excerpt: 'waiting text', why: '独立校验',
    contextTokens:256,contextWindow:1024,contextPercent:25,fingerprint:'abcdef010203'.repeat(5)+'abcd' };
  const b = { ...row('second', false), phase: 'streaming', conversationId: 'session-b', excerpt: 'beta' };
  const eventId = randomUUID();
  const receive = (rows, index) => stream.onEvent(frame('snapshot',4,rows,{eventId,chunk:{index,total:2}}));
  receive([b], 0);
  assert.equal(stream.getBody().since.cursor, null);
  assert.equal(ui.byText('Row second'), undefined);
  receive([a], 1);
  assert.ok(ui.byText('Row second'));
  assert.ok(ui.byText('独立校验'));
  assert.ok(ui.byText('25% · 256 / 1024'));
  assert.ok(ui.byText('abcdef010203'));
  const input = findAll(ui.view, node => node.props['aria-label'] === '调整指令')[0];
  input.focus();
  input.value = '补测试'; input.fire('input');
  stream.onEvent(frame('delta',5,[{ ...a, excerpt: '更新',
    children:[{ agentType:'explore', status:'running' }] }]));
  assert.ok(ui.byText('explore · running'));
  assert.equal(ui.document.activeElement, input);
  assert.equal(input.value, '补测试');
  assert.ok(ui.byText('更新'));
  const search = findAll(ui.view, node => node.props['aria-label'] === '搜索会话')[0];
  search.value = 'beta'; search.fire('input');
  assert.ok(ui.byText('Row second'));
  assert.equal(ui.byText('独立校验'), undefined);
  search.value = ''; search.fire('input');
  stream.onEvent(frame('delta',6,[{...b, id:'next',turnId:'turn-next',title:'下一轮'}]));
  assert.equal(ui.byText('Row second'),undefined,'a new turn replaces the previous session row');
  assert.ok(ui.byText('下一轮'));
  stream.onEvent(frame('snapshot',0,[],{cursor:{ ...cursor('revoked',0),aclVersion:'acl2' }}));
  assert.equal(ui.byText('更新'), undefined);
  assert.equal(ui.byText('Row second'), undefined);
});

test('mission lifecycle replaces snapshots, merges deltas and retires old streams on scope and view changes', async () => {
  const ui = dashboard();
  ui.nodes.get('automation-tab').fire('click');
  assert.equal(ui.streams.length, 0);
  const nav = findAll(ui.view, node => node.tag === 'button' && node.children.some(child => child.textContent === '运行控制'))[0];
  assert.ok(nav);
  nav.fire('click');
  const first = ui.streams[0];
  const session = { scope: 'session', conversationId: 'session-a' };
  assert.deepEqual(normalized(first.getBody()), { since: { mission: session, cursor: null } });
  first.onEvent({ kind: 'snapshot', cursor: cursor('server-session', 5), rows: [row('recent', false), row('waiting', true, [hostCard, steerCard])] });
  assert.deepEqual(findAll(ui.view, node => node.textContent.startsWith('Row ')).map(node => node.textContent), ['Row waiting', 'Row recent']);
  const approval = ui.byText('同意');
  approval.focus();
  first.onEvent({ kind: 'delta', cursor: cursor('server-session', 7), rows: [{ ...row('waiting', true, [hostCard, steerCard]), title: 'Row updated' }] });
  assert.equal(ui.document.activeElement?.textContent, '同意');
  assert.ok(ui.byText('Row recent'));
  assert.deepEqual(normalized(first.getBody().since.cursor), cursor('server-session', 7));
  first.onEvent({ kind: 'delta', cursor: cursor('server-session', 8, 'old-host'), rows: [row('foreign', true)] });
  assert.equal(ui.byText('Row foreign'), undefined);
  first.onEvent({ kind: 'snapshot', cursor: cursor('server-session', 0, 'restarted'), rows: [row('new', false)] });
  assert.equal(ui.byText('Row recent'), undefined);
  assert.ok(ui.byText('Row new'));
  const select = findAll(ui.view, node => node.tag === 'select')[0];
  select.value = 'project';
  select.fire('change');
  assert.equal(first.stopped, true);
  const second = ui.streams[1];
  assert.deepEqual(normalized(second.getBody()), { since: { mission: { scope: 'project', conversationId: 'session-a' }, cursor: null } });
  first.onEvent({ kind: 'snapshot', cursor: cursor('server-session', 100), rows: [row('retired', true)] });
  assert.equal(ui.byText('Row retired'), undefined);
  ui.H.projectsLogic = { samePath: (left, right) => left === right };
  ui.H.state.projects = [{ path: 'beta', id: 'project-beta' }];
  ui.H.state.selectedProject = 'beta';
  ui.H.automation.refreshIfActive();
  assert.equal(second.stopped, true);
  const selectedProject = ui.streams[2];
  assert.deepEqual(normalized(selectedProject.getBody().since.mission), { scope: 'project', projectId: 'project-beta' });
  select.value = 'all';
  select.fire('change');
  assert.equal(selectedProject.stopped, true);
  const all = ui.streams[3];
  assert.deepEqual(normalized(all.getBody()), { since: { mission: { scope: 'all' }, cursor: null } });
  all.onEvent({ kind: 'snapshot', cursor: cursor('server-all', 3), rows: [row('all', false)] });
  ui.document.hidden = true;
  ui.document.fire('visibilitychange');
  assert.equal(all.stopped, true);
  ui.document.hidden = false;
  ui.document.fire('visibilitychange');
  assert.equal(ui.streams.length, 5);
  assert.deepEqual(normalized(ui.streams[4].getBody().since.cursor), cursor('server-all', 3));
  ui.nodes.get('chat-tab').fire('click');
  assert.equal(ui.streams[4].stopped, true);
});

test('host actions send only the published card version and retry the same command; steer has a labeled form', async () => {
  const ui = dashboard();
  ui.nodes.get('automation-tab').fire('click');
  findAll(ui.view, node => node.tag === 'button' && node.children.some(child => child.textContent === '运行控制'))[0].fire('click');
  ui.streams[0].onEvent({ kind: 'snapshot', cursor: cursor('server-session', 5), rows: [row('waiting', true, [hostCard, steerCard])] });
  ui.byText('同意').fire('click');
  assert.deepEqual(ui.actions[0].scope, { scope: 'session', conversationId: 'session-a' });
  assert.deepEqual({ ...ui.actions[0].command, idempotencyKey: undefined }, { ...hostCard, idempotencyKey: undefined });
  ui.actions[0].reject(Object.assign(Error('offline'), { status: 0 }));
  await tick();
  assert.ok(findAll(ui.view, node => /重试/.test(node.textContent)).length);
  ui.byText('同意').fire('click');
  assert.deepEqual(ui.actions[1].command, ui.actions[0].command);
  ui.actions[1].resolve({ status: 'duplicate' });
  const input = findAll(ui.view, node => node.tag === 'input' && node.props['aria-label'] === '调整指令')[0];
  assert.ok(input);
  input.value = 'Focus on verification';
  input.fire('input');
  input.focus();
  ui.streams[0].onEvent({ kind: 'delta', cursor: cursor('server-session', 6),
    rows: [{ ...row('waiting', true, [hostCard, steerCard]), title: 'Waiting with updates' }] });
  assert.equal(ui.document.activeElement?.props['aria-label'], '调整指令');
  assert.equal(ui.document.activeElement?.value, 'Focus on verification');
  findAll(ui.view, node => node.tag === 'form')[0].fire('submit');
  assert.equal(ui.actions[2].command.text, 'Focus on verification');
  assert.equal(ui.actions[2].command.expectedVersion, hostCard.expectedVersion);
  assert.ok(ui.actions[2].command.idempotencyKey);
  ui.actions[2].reject(Object.assign(Error('stale'), { status: 409 }));
  await tick();
  assert.ok(findAll(ui.view, node => /过期/.test(node.textContent)).length);
});

test('the last uncertain action can be replayed after its card disappears, only in its active scope', async () => {
  const ui = dashboard();
  ui.nodes.get('automation-tab').fire('click');
  const nav = name => findAll(ui.view, node => node.tag === 'button' && node.children.some(child => child.textContent === name))[0];
  nav('运行控制').fire('click');
  const first = ui.streams[0];
  first.onEvent({ kind: 'snapshot', cursor: cursor('server-session', 5), rows: [row('waiting', true, [hostCard])] });
  const approval = ui.byText('同意');
  approval.fire('click');
  first.onEvent({ kind: 'delta', cursor: cursor('server-session', 6), rows: [row('waiting', false)] });
  ui.actions[0].reject(Object.assign(Error('offline'), { status: 0 }));
  await tick();
  assert.equal(ui.byText('同意'), undefined);
  const retry = ui.byText('重试上次操作');
  assert.equal(retry?.tag, 'button');
  assert.equal(retry.hidden, false);
  retry.focus();
  first.onEvent({ kind: 'delta', cursor: cursor('server-session', 7), rows: [row('other', false)] });
  assert.equal(ui.document.activeElement, retry);
  approval.fire('click');
  assert.equal(ui.actions.length, 1);
  const select = findAll(ui.view, node => node.tag === 'select')[0];
  select.value = 'all';
  select.fire('change');
  assert.equal(retry.hidden, true);
  retry.fire('click');
  assert.equal(ui.actions.length, 1);
  select.value = 'session';
  select.fire('change');
  ui.streams.at(-1).onEvent({ kind: 'snapshot', cursor: cursor('server-session', 8), rows: [row('waiting', false)] });
  assert.equal(retry.hidden, false);
  nav('轮次看板').fire('click');
  assert.equal(retry.hidden, true);
  retry.fire('click');
  assert.equal(ui.actions.length, 1);
  nav('运行控制').fire('click');
  assert.equal(retry.hidden, false);
  retry.fire('click');
  retry.fire('click');
  assert.equal(ui.actions.length, 2);
  assert.deepEqual(ui.actions[1].scope, ui.actions[0].scope);
  assert.deepEqual(ui.actions[1].command, ui.actions[0].command);
  ui.actions[1].resolve({ status: 'duplicate' });
  await tick();
  assert.equal(retry.hidden, true);
  assert.ok(ui.byText('此操作已执行，已确认原回执。'));
});
