import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../../workbench/automation.js', import.meta.url), 'utf8');

function element(tag, props = {}, ...children) {
  const listeners = new Map();
  return {
    tag, props, children: children.flat(Infinity).filter(Boolean), value: props.value, textContent: props.text ?? '',
    addEventListener(type, listener) { listeners.set(type, listener); },
    fire(type) { return (listeners.get(type) ?? props[`on${type}`])?.(); },
    append(...nodes) { this.children.push(...nodes.flat(Infinity).filter(Boolean)); },
    replaceChildren(...nodes) { this.children = nodes.flat(Infinity).filter(Boolean); },
    querySelector(name) { return this.children.find(child => child.tag === name); },
    setAttribute() {}, removeAttribute() {}, after() {}, focus() {},
  };
}

function find(node, predicate) {
  if (predicate(node)) return node;
  for (const child of node.children ?? []) {
    const result = find(child, predicate);
    if (result) return result;
  }
}

test('dashboard drops obsolete overview results and opens the selected turn', async () => {
  const nodes = new Map(['automation-tab', 'chat-tab', 'btn-control-center', 'automation-view', 'chat-view', 'center']
    .map(id => [id, element('div', { id })]));
  const view = nodes.get('automation-view');
  view.hidden = true;
  const requests = [];
  const opened = [];
  const H = {
    h: element, composer: { dismissPopups() {} },
    state: { currentId: 'session-a', selectedProject: 'alpha', convs: new Map([['session-a', { project: 'alpha' }]]) },
    runWhy: { facts: () => null, metrics: () => '', mount: () => ({ reset() {} }) },
    automationRules: () => ({ update() {} }),
    api: { automationOverview(query) { return new Promise(reply => requests.push({ query, reply })); } },
    actions: { open(...args) { opened.push(args); } },
  };
  runInNewContext(script, { document: { getElementById: id => nodes.get(id), addEventListener() {} },
    window: { H, addEventListener() {} }, URLSearchParams });
  const snapshot = (kind, title) => ({ scope: { kind, label: title, projectId: 'alpha', conversationId: 'session-a' },
    runs: [{ kind: 'chat', id: title, title, state: 'completed', conversationId: 'session-a', turnId: 'turn-a', updatedAt: 1 }],
    approvals: [], events: [], notices: [], rules: [], asOf: 1 });

  nodes.get('automation-tab').fire('click');
  const control = find(view, node => node.tag === 'select');
  assert.equal(control.value, 'session');
  assert.equal(requests[0].query, 'scope=session&conversationId=session-a');
  control.value = 'project';
  control.fire('change');
  assert.equal(requests[1].query, 'scope=project&conversationId=session-a');
  requests[1].reply(snapshot('project', 'Current project result'));
  await new Promise(resolve => setImmediate(resolve));
  requests[0].reply(snapshot('session', 'Old session result'));
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(find(view, node => node.textContent === 'Current project result'),
    find(view, node => node.props?.class === 'automation-message' && node.textContent)?.textContent);
  assert.equal(find(view, node => node.textContent === 'Old session result'), undefined);
  await find(view, node => node.tag === 'button' && node.textContent === '打开轮次').fire('click');
  assert.equal(opened[0][0], 'session-a');
  assert.equal(opened[0][1].turnId, 'turn-a');

  control.value = 'all';
  control.fire('change');
  nodes.get('chat-tab').fire('click');
  requests[2].reply(snapshot('all', 'Hidden dashboard result'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(find(view, node => node.textContent === 'Hidden dashboard result'), undefined);
});
