/** Pure-local VM tests for the work-item receipt UI: host check-run acceptance, legacy provenance and preserved flows. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../../workbench/work-items.js', import.meta.url), 'utf8');
const projectId = 'proj-a';
const projectPath = 'E:\\projects\\alpha';
const stamp = '2026-12-12T02:00:00.000Z';

/** Minimal DOM stub in the same style as automation-scope.test.mjs, extended for dialog/forms. */
function element(tag, props = {}, ...children) {
  const listeners = new Map();
  return {
    tag, props, children: children.flat(Infinity).filter(Boolean), value: props.value ?? '',
    textContent: props.text ?? '', disabled: !!props.disabled, dataset: {}, open: false, hidden: false,
    addEventListener(type, listener) { listeners.set(type, listener); },
    fire(type, event = { preventDefault() {}, isTrusted: true }) {
      const listener = listeners.get(type) ?? props[`on${type}`];
      return listener?.(event);
    },
    append(...nodes) { this.children.push(...nodes.flat(Infinity).filter(Boolean)); },
    replaceChildren(...nodes) { this.children = nodes.flat(Infinity).filter(Boolean); },
    querySelector(selector) {
      const parts = selector.split(' ');
      const last = parts.at(-1);
      const match = node => last.startsWith('.') ? node.props?.class?.split(' ').includes(last.slice(1)) : node.tag === last;
      const search = node => {
        for (const child of node.children ?? []) {
          if (match(child)) return child;
          const found = search(child);
          if (found) return found;
        }
      };
      return search(this);
    },
    showModal() { this.open = true; },
    close() { this.open = false; this.fire('close'); },
    focus() {}, remove() {}, setAttribute() {}, removeAttribute() {},
  };
}

function find(node, predicate) {
  if (!node || typeof node !== 'object') return undefined;
  if (predicate(node)) return node;
  for (const child of node.children ?? []) {
    const result = find(child, predicate);
    if (result) return result;
  }
}

const texts = node => {
  const out = [];
  const walk = current => {
    if (!current || typeof current !== 'object') return;
    if (current.textContent) out.push(current.textContent);
    (current.children ?? []).forEach(walk);
  };
  walk(node);
  return out;
};
const buttonNamed = (root, name) => find(root, node => node.tag === 'button' && node.textContent === name);
const settle = () => new Promise(resolve => setImmediate(resolve));

/** Boot the real script against stubbed H/fetch and return the mounted dialog plus the request log. */
function mount(detailPayload, { listItems, ledger } = {}) {
  const view = element('div', { id: 'automation-view' });
  const actions = element('div', { class: 'automation-actions' });
  view.append(element('div', { class: 'automation-header' }, actions));
  const requests = [];
  const opened = [];
  const project = { id: projectId, path: projectPath, name: '当前项目' };
  const H = {
    h: element,
    key: () => 'cap-key',
    state: { currentId: 'conv-a', draft: {}, selectedProject: projectPath,
      projects: [project], convs: new Map([['conv-a', { id: 'conv-a', project: projectPath }]]) },
    projectsLogic: { samePath: (left, right) => left === right },
    api: { ledger, conversation: async id => ({ conversation: { id, project: projectPath } }) },
    actions: { open: async (...args) => { opened.push(args); } },
  };
  const fetchStub = async (url, init) => {
    const path = decodeURIComponent(url.replace(`/api/chat/work-items/${projectId}`, ''));
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(init.body) : undefined;
    requests.push({ path, method, body });
    assert.equal(init.headers.Authorization, 'Bearer cap-key');
    let payload;
    if (path === '') payload = { items: listItems ?? [{ id: 'item-1', projectId, title: '事项一', status: 'open', archivedAt: null }] };
    else if (path === '/items/item-1') payload = detailPayload();
    else if (path.endsWith('/run')) payload = { runId: 'run-new', status: 'passed' };
    else if (path.endsWith('/accept')) payload = { projectId, itemId: 'item-1', taskId: 'task-1', provenance: 'host-check-run', runId: body.runId };
    else if (path === '/revisions') payload = { projectId, requestId: body.requestId, itemId: 'item-1', status: 'pending',
      expectedRevision: body.expectedRevision, change: body.change };
    else if (path.endsWith('/approve')) payload = { projectId, requestId: path.split('/')[2], itemId: 'item-1', status: 'applied' };
    else throw new Error(`Unexpected route in test: ${method} ${path}`);
    return { ok: true, status: 200, json: async () => payload };
  };
  runInNewContext(script, {
    document: { getElementById: id => (id === 'automation-view' ? view : null) },
    window: { H }, fetch: fetchStub, MutationObserver: class { observe() {} },
    crypto: { randomUUID: () => `uuid-${Math.random().toString(16).slice(2)}` },
    URLSearchParams, Date, JSON, Math, Error, encodeURIComponent, decodeURIComponent,
  });
  const dialog = find(view, node => node.tag === 'dialog');
  return { view, dialog, requests, opened, openItems: () => buttonNamed(actions, '项目事项').fire('click') };
}

/** A detail payload with one original task, one linked check and configurable state/runs/receipt. */
function detail({ state = 'pending', accepted = false, checkRuns, receipt, revision = 3, configuredChecks } = {}) {
  return () => ({
    item: { id: 'item-1', projectId, title: '事项一', revision, status: 'open', archivedAt: null,
      tasks: [
        { kind: 'task', id: 'task-1', originalText: '实现导出', doneWhen: '导出可用', accepted,
          ...(state === 'legacy-missing' ? {} : { acceptanceState: state }) },
        { kind: 'check', id: 'check-1', taskId: 'task-1', originalText: '跑导出测试', doneWhen: '测试通过' },
      ] },
    acceptances: receipt ? [receipt] : [],
    ...(checkRuns ? { checkRuns } : {}),
    ...(configuredChecks ? { configuredChecks } : {}),
  });
}
const run = (runId, status, overrides = {}) => ({ runId, taskId: 'task-1', checkTaskId: 'check-1',
  itemRevision: 3, finishedAt: stamp, status, ...overrides });

test('a new task pins the exact selected live requirement revision before approval', async () => {
  const app = mount(detail(), { ledger: async id => {
    assert.equal(id, 'conv-a');
    return { items: [{ id: 'r1', revision: 3, text: '导出明细', status: 'open' },
      { id: 'r2', revision: 4, text: '已取消', status: 'dropped-by-user' }] };
  } });
  app.openItems(); await settle();
  buttonNamed(app.dialog, '新建事项').fire('click'); await settle();
  const selector = app.dialog.querySelector('select');
  assert.equal(selector.children.length, 2);
  selector.value = 'r1';
  app.dialog.querySelector('form').fire('submit'); await settle();
  const proposal = app.requests.find(entry => entry.path === '/revisions');
  assert.equal(proposal.body.change.tasks[0].requirementRevision, 3);
  assert.equal(proposal.body.change.tasks[0].requirementId, 'r1');
});

test('detail renders host acceptanceState and only same-task same-revision runs', async () => {
  const app = mount(detail({ state: 'outdated', accepted: false, checkRuns: [
    run('run-ok', 'passed'), run('run-old', 'passed', { itemRevision: 2 }),
    run('run-other', 'passed', { taskId: 'task-2' }), run('run-bad', 'failed'), run('run-exp', 'expired'),
  ] }));
  app.openItems();
  await settle();
  buttonNamed(app.dialog, '事项一').fire('click');
  await settle();
  const all = texts(app.dialog);
  assert.ok(all.includes('证据已过期（内容或修订已变更，需重新验收）'), all.join('|'));
  assert.ok(all.some(text => text.includes('run-ok') && text.includes('通过')));
  assert.ok(all.some(text => text.includes('run-bad') && text.includes('失败')));
  assert.ok(all.some(text => text.includes('run-exp') && text.includes('已过期')));
  assert.ok(!all.some(text => text.includes('run-old')), 'stale-revision run must not render');
  assert.ok(!all.some(text => text.includes('run-other')), 'other-task run must not render');
  assert.ok(buttonNamed(app.dialog, '关闭事项').disabled, 'close stays disabled until accepted');
});

test('a configured check sends only the approved identifiers and revision to the host', async () => {
  const app = mount(detail({ configuredChecks: ['check-1'] }));
  app.openItems();
  await settle();
  buttonNamed(app.dialog, '事项一').fire('click');
  await settle();
  buttonNamed(app.dialog, '运行宿主检查').fire('click');
  await settle();
  const post = app.requests.find(entry => entry.method === 'POST');
  assert.deepEqual(post, { path: '/items/item-1/tasks/task-1/checks/check-1/run', method: 'POST', body: { expectedRevision: 3 } });
});

test('acceptance submits only expectedRevision and the selected host runId', async () => {
  const app = mount(detail({ checkRuns: [run('run-ok', 'passed'), run('run-bad', 'failed')] }));
  app.openItems();
  await settle();
  buttonNamed(app.dialog, '事项一').fire('click');
  await settle();
  buttonNamed(app.dialog, '登记验收').fire('click');
  await settle();
  const select = find(app.dialog, node => node.tag === 'select');
  const options = select.children.filter(node => node.tag === 'option');
  assert.deepEqual(options.map(option => option.value), ['', 'run-ok'], 'failed runs are not selectable');
  assert.equal(options[0].props.disabled, true);
  select.value = 'run-ok';
  const form = find(app.dialog, node => node.tag === 'form');
  form.fire('submit');
  await settle(); await settle();
  const post = app.requests.find(entry => entry.method === 'POST' && entry.path.endsWith('/accept'));
  assert.deepEqual(post.body, { expectedRevision: 3, runId: 'run-ok' });
  assert.ok(!app.requests.some(entry => entry.path === '/evidence'), 'legacy evidence route must not be called');
});

test('empty submit never posts and unknown run values are refused', async () => {
  const app = mount(detail({ checkRuns: [run('run-ok', 'passed')] }));
  app.openItems();
  await settle();
  buttonNamed(app.dialog, '事项一').fire('click');
  await settle();
  buttonNamed(app.dialog, '登记验收').fire('click');
  await settle();
  const form = find(app.dialog, node => node.tag === 'form');
  form.fire('submit');
  await settle();
  const select = find(app.dialog, node => node.tag === 'select');
  select.value = 'forged-run';
  form.fire('submit');
  await settle();
  assert.ok(!app.requests.some(entry => entry.method === 'POST'), 'no acceptance without a real host run');
});

test('without passed host runs the view states no usable host evidence and offers no submit', async () => {
  const app = mount(detail({ checkRuns: [run('run-exp', 'expired')] }));
  app.openItems();
  await settle();
  buttonNamed(app.dialog, '事项一').fire('click');
  await settle();
  buttonNamed(app.dialog, '登记验收').fire('click');
  await settle();
  const all = texts(app.dialog);
  assert.ok(all.some(text => text.includes('无可用宿主证据')), all.join('|'));
  assert.ok(all.some(text => text.includes('run-exp') && text.includes('不可用于验收')));
  assert.equal(buttonNamed(app.dialog, '确认登记验收'), undefined);
  assert.ok(!app.requests.some(entry => entry.path === '/evidence'));
});

test('uncertified runs are labeled as unverified and excluded from selectable evidence', async () => {
  const app = mount(detail({ state: 'uncertified', checkRuns: [run('run-unc', 'uncertified')] }));
  app.openItems();
  await settle();
  buttonNamed(app.dialog, '事项一').fire('click');
  await settle();
  const all = texts(app.dialog);
  assert.ok(all.includes('待核（检查运行未提供有效测试证据）'), all.join('|'));
  assert.ok(all.some(text => text.includes('run-unc') && text.includes('未认证')));
  assert.ok(buttonNamed(app.dialog, '关闭事项').disabled, 'uncertified must not unlock close');
  assert.ok(buttonNamed(app.dialog, '登记验收'), 're-acceptance stays available');
});

test('missing checkRuns field on old responses never displays evidence as verified', async () => {
  const app = mount(detail({ state: 'legacy-missing', accepted: true,
    receipt: { taskId: 'task-1', provenance: 'legacy', revision: 3, source: null } }));
  app.openItems();
  await settle();
  buttonNamed(app.dialog, '事项一').fire('click');
  await settle();
  const all = texts(app.dialog);
  assert.ok(all.includes('待核（证据未经宿主验证）'), all.join('|'));
  assert.ok(all.some(text => text.includes('旧回执') && text.includes('待核')));
  assert.ok(!all.some(text => text === '已验收' || text.includes('已验收（宿主证据）')));
  assert.ok(buttonNamed(app.dialog, '关闭事项').disabled, 'legacy acceptance must not unlock close');
  assert.ok(buttonNamed(app.dialog, '登记验收'), 're-acceptance stays available');
});

test('host-check-run receipt keeps provenance and runId visible when accepted', async () => {
  const app = mount(detail({ state: 'accepted', accepted: true,
    receipt: { taskId: 'task-1', provenance: 'host-check-run', runId: 'run-ok', revision: 3, source: null } }));
  app.openItems();
  await settle();
  buttonNamed(app.dialog, '事项一').fire('click');
  await settle();
  const all = texts(app.dialog);
  assert.ok(all.includes('已验收（宿主证据）'), all.join('|'));
  assert.ok(all.some(text => text.includes('宿主检查运行：run-ok')));
  assert.equal(buttonNamed(app.dialog, '关闭事项').disabled, false);
});

test('legacy chat-turn evidence link still opens the original round', async () => {
  const source = { conversationId: 'conv-a', turnId: 'turn-9', title: '旧轮次', endedAt: stamp, result: 'verified' };
  const app = mount(detail({ state: 'accepted', accepted: true,
    receipt: { taskId: 'task-1', provenance: 'host-check-run', runId: 'run-ok', revision: 3, source } }));
  app.openItems();
  await settle();
  buttonNamed(app.dialog, '事项一').fire('click');
  await settle();
  buttonNamed(app.dialog, '查看证据轮次').fire('click');
  await settle(); await settle();
  assert.deepEqual(JSON.parse(JSON.stringify(app.opened)), [['conv-a', { turnId: 'turn-9' }]]);
});

test('revise preview and close approval flows are preserved', async () => {
  const app = mount(detail({ state: 'accepted', accepted: true,
    receipt: { taskId: 'task-1', provenance: 'host-check-run', runId: 'run-ok', revision: 3, source: null } }));
  app.openItems();
  await settle();
  buttonNamed(app.dialog, '事项一').fire('click');
  await settle();
  buttonNamed(app.dialog, '关闭事项').fire('click');
  await settle();
  const approve = buttonNamed(app.dialog, '确认关闭');
  assert.ok(approve, 'close preview must render');
  approve.fire('click', { isTrusted: true });
  await settle(); await settle();
  const proposal = app.requests.find(entry => entry.method === 'POST' && entry.path === '/revisions');
  assert.equal(proposal.body.change.kind, 'close');
  assert.equal(proposal.body.expectedRevision, 3);
  const approval = app.requests.find(entry => entry.path.endsWith('/approve'));
  assert.deepEqual(approval.body, { confirmed: true });
});
