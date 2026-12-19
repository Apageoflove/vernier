// Drive native events through the Svelte chat installer and the real workbench API client.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { browser, bundle } from './next-retrieve-fixture.mjs';

const source = file => readFileSync(new URL(`../../workbench/${file}`, import.meta.url), 'utf8');
const parent = 'root/session';
const destination = 'linked-workspace';
const listing = '/api/chat/conversations/root%2Fsession/supervisor';
const handoff = `${listing}/handoff`;
const workspace = `/api/chat/conversations/${destination}`;
const buttonText = '交接并打开编程会话';
const success = (runId, role = 'writer') => ({ runId, role, settlement: { outcome: 'succeeded' } });
const packet = { conversationId: destination, task: 'Edit the fixture', goal: { turnId: 'goal', text: 'Verify it' },
  plan: { turnId: 'plan', items: [{ text: 'Check the diff', status: 'pending' }] },
  openDecisions: [{ turnId: 'goal', approvalId: 'fixture', toolName: 'edit', summary: 'Confirm edit' }], memoryIds: ['fixture-visible'] };

const button = card => [...card.querySelectorAll('button')].find(el => el.textContent === buttonText);
const hasText = (card, text) => [...card.querySelectorAll('.agent-meta')].some(el => el.textContent === text);
const replyOk = () => ({ ok: true, json: async () => ({ runId: 'retry-child' }) });
const flush = () => new Promise(resolve => setImmediate(resolve));

/** Replace only the network and outer workbench commands, keeping authorization and request formatting. */
async function setup(t, { existingDraft = '', retryActions, preservedWriters, retry = async () => replyOk(), confirm = async () => false, runs = [success('writer')], post = async () => ({ json: async () => packet, ok: true }) } = {}) {
  const requests = [], opened = [], errors = [], details = [], drafts = [];
  const reply = data => ({ ok: true, json: async () => data });
  const { w, d } = browser(t, '', '#key=test-capability');
  w.fetch = async (path, init) => {
      requests.push({ path, ...init });
      if (path === listing) return reply({ root: { rootRunId: 'root' }, runs, retryActions, preservedWriters });
      if (path === listing + '/retry') return retry();
      if (path === handoff) return post();
      if (path === workspace) return reply({ conversation: { id: destination, project: 'managed checkout' } });
      return { ok: false, status: 404, json: async () => ({ error: 'Unknown route' }) };
  };
  w.eval(source('api.js'));
  const H = w.H;
  H.state.currentId = parent;
  Object.assign(H, {
    icon: () => d.createElement('i'), fmt: { span: () => NaN, num: String },
    actions: { open(id) { H.state.currentId = id; opened.push(H.state.convs.get(id)?.id); } },
    composer: { isEmpty: () => !existingDraft, setText: text => drafts.push(text) },
    panels: { showAgent: id => details.push(id) },
    confirm,
    toast: (text, level) => errors.push({ text, level }),
  });
  w.eval(await bundle("import {installChat} from './chat-main.ts'; installChat(window.H);"));
  const card = (id, status = 'completed', responseModel) => ({ kind: 'subagent', id, status, modelId: 'sample-model', responseModel });
  const render = (...blocks) => {
    const node = H.renderTurn({ id: 'turn', conversationId: parent, blocks, status: 'done' });
    d.body.append(node);
    return node;
  };
  return { requests, opened, errors, details, drafts, render, card };
}

test('only completed, successful managed writers offer explicit handoff to the linked conversation', async t => {
  const { requests, opened, details, drafts, render, card } = await setup(t, { runs: [success('writer'), success('reviewer', 'reviewer'), success('running')] });
  const ids = ['supervisor:writer', 'supervisor:reviewer', 'supervisor:missing', 'supervisor:running', 'legacy'];
  const turn = render(...ids.map(id => card(id, id.endsWith('running') ? 'running' : 'completed')));
  const cards = ids.map(id => turn.querySelector('[data-block-id="' + id + '"]'));
  await flush();

  assert.deepEqual(requests.map(({ path, method }) => [path, method]), [[listing, 'GET']]);
  assert.equal(requests[0].headers.Authorization, 'Bearer test-capability');
  assert.ok(hasText(cards[0], '0 个步骤 · 所选模型 sample-model · 供应商型号未确认 · 运行 ID writer'));
  assert.ok(cards[0].querySelector('.pill.st-completed'));
  assert.deepEqual(cards.map(card => Boolean(button(card))), [true, false, false, false, false]);
  cards[0].children[0].click();
  assert.deepEqual(details, ['supervisor:writer']);

  button(cards[0]).click();
  button(cards[0]).click();
  await flush();
  assert.deepEqual(requests.map(({ path, method }) => [path, method]), [[listing, 'GET'], [handoff, 'POST'], [workspace, 'GET']]);
  assert.equal(requests[1].headers.Authorization, 'Bearer test-capability');
  assert.deepEqual(JSON.parse(requests[1].body), { runId: 'writer' });
  assert.deepEqual(opened, [destination]);
  assert.equal(drafts.length, 1);
  assert.deepEqual(JSON.parse(drafts[0].split('\n').at(-1)), packet);
  assert.deepEqual(details, ['supervisor:writer']);
});

test('a rejected handoff reports the server error and leaves the action retryable', async t => {
  const post = async () => ({ ok: false, status: 409, json: async () => ({ error: 'HEAD 已发生变化' }) });
  const { errors, requests, opened, render, card } = await setup(t, { post });
  const turn = render(card('supervisor:writer'));
  await flush();
  const action = button(turn);
  action.click();
  await flush();
  assert.deepEqual(errors, [{ text: 'HEAD 已发生变化', level: 'error' }]);
  assert.deepEqual(opened, []);
  assert.equal(action.disabled, false);
  action.click();
  await flush();
  assert.deepEqual(requests.map(({ path }) => path), [listing, handoff, handoff]);
});

test('managed failure shows receipt data and posts once after explicit confirmation', async t => {
  const confirmations = [];
  let confirmResult = false;
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const failed = (runId, role, actualCostMicros) => ({ runId, role, settlement: { outcome: 'failed', actualCostMicros } });
  const { requests, details, render, card } = await setup(t, {
    runs: [failed('source', 'explorer', 12345), failed('writer', 'writer'), failed('secondary', 'explorer', 0)],
    retryActions: { source: { tier: 'T2', modelId: 'fixture/next', trigger: 'consecutive-no-progress' } },
    preservedWriters: ['writer'],
    confirm: async dialog => { confirmations.push(dialog); return confirmResult; },
    retry: async () => { await held; return replyOk(); },
  });
  const ids = ['supervisor:source', 'supervisor:writer', 'supervisor:secondary', 'legacy'];
  const turn = render(...ids.map(id => card(id, 'failed')));
  const cards = ids.map(id => turn.querySelector('[data-block-id="' + id + '"]'));
  await flush();
  const action = cards[0].querySelector('button');
  assert.equal(action.textContent, '申请升档重试 · T2 · fixture/next');
  assert.ok(hasText(cards[0], '实际费用 US$0.012345'));
  assert.ok(hasText(cards[1], '实际费用未确认'));
  assert.ok(cards[1].textContent.includes('已保留隔离工作树'));
  assert.ok(hasText(cards[2], '实际费用 US$0.000000'));
  assert.ok(cards.slice(1).every(card => !card.querySelector('button')));
  assert.deepEqual(confirmations, []);
  assert.deepEqual(requests.map(({ method }) => method), ['GET']);
  cards[0].children[0].click();
  assert.deepEqual(details, ['supervisor:source']);
  assert.deepEqual(confirmations, []);
  action.click();
  await flush();
  assert.equal(confirmations.length, 1);
  assert.match(confirmations[0].body, /重复轮次未取得新证据.*fixture[/]next/);
  assert.deepEqual(requests.map(({ method }) => method), ['GET']);
  confirmResult = true;
  action.click();
  action.click();
  await flush();
  assert.equal(confirmations.length, 2);
  assert.deepEqual(requests.map(({ method }) => method), ['GET', 'POST']);
  assert.equal(requests[1].path, listing + '/retry');
  assert.equal(requests[1].headers.Authorization, 'Bearer test-capability');
  assert.deepEqual(JSON.parse(requests[1].body), { runId: 'source', tier: 'T2' });
  release();
  await flush();
  assert.equal(action.disabled, true);
});

test('handoff leaves a saved destination draft intact', async t => {
  const { requests, opened, drafts, render, card } = await setup(t, { existingDraft: 'unfinished user draft' });
  const turn = render(card('supervisor:writer'));
  await flush();
  button(turn).click();
  await flush();
  assert.deepEqual(opened, [destination]);
  assert.deepEqual(drafts, []);
  assert.deepEqual(requests.map(({ path }) => path), [listing, handoff, workspace]);
});


test('managed child card distinguishes selected and provider-reported model', async t => {
  const { render, card } = await setup(t);
  const observed = render(card('supervisor:writer', 'completed', 'vendor/observed'));
  const label = [...observed.querySelectorAll('.agent-meta')].find(el => el.textContent.includes('所选模型 sample-model'));
  assert.ok(label?.textContent.includes('供应商回报 vendor/observed'));
  const unconfirmed = render(card('supervisor:writer'));
  assert.ok(unconfirmed.querySelector('.agent-meta').textContent.includes('供应商型号未确认'));
});
