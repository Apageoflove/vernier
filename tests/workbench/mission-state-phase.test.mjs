/** Exercise live list labels and their selected-turn controls in the isolated workbench DOM. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { browserRuntime } from '../helpers/browser-runtime.ts';

/** Load the production DOM, styles and SSE reader with in-memory replies only. */
async function panel(t) {
  const { chromium, executablePath } = await browserRuntime();
  for (const path of [executablePath, process.env.TEMP, process.env.USERPROFILE]) assert.match(path, /^E:[\\/]/i);
  const browser = await chromium.launch({ executablePath, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, viewport: { width: 960, height: 900 } });
  page.setDefaultTimeout(3000);
  await page.setContent(`<!doctype html><html lang="zh"><body>
    <button id="btn-control-center">中台</button><button id="automation-tab"></button><button id="chat-tab"></button>
    <main id="center"><div id="chat-view"></div><section id="automation-view" hidden></section></main></body></html>`);
  await page.evaluate(() => {
    Object.defineProperty(window, 'sessionStorage', { value: { getItem: () => 'fixture' } });
    if (!crypto.randomUUID) crypto.randomUUID = () => '00000000-0000-4000-8000-000000000001';
    window.actions = [];
    window.fetch = async (path, init) => {
      if (path === '/api/chat/events') {
        window.since = JSON.parse(init.body).since;
        return new Response(new ReadableStream({ start(controller) {
          window.deliver = event => controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(event) + '\n\n'));
        } }));
      }
      if (path === '/api/chat/mission-control/actions') {
        window.actions.push(JSON.parse(init.body));
        return Response.json({ status: 'applied', receiptId: 'local' });
      }
      if (path.startsWith('/api/chat/automation?')) return Response.json({ rules: [], approvals: [], runs: [], events: [], notices: [], asOf: 1 });
      throw Error('Unexpected endpoint');
    };
  });
  const read = name => readFileSync(new URL('../../workbench/' + name, import.meta.url), 'utf8');
  for (const name of ['app.css', 'tokens.css', 'components.css', 'automation.css']) await page.addStyleTag({ content: read(name) });
  for (const name of ['api.js', 'ui.js']) await page.addScriptTag({ content: read(name) });
  await page.evaluate(() => Object.assign(window.H, {
    composer: { dismissPopups() {} }, layout: { closeNarrowLeft() {} },
    automationRules: () => ({ update() {} }), runWhy: { mount: () => ({ reset() {} }) },
  }));
  await page.addScriptTag({ content: read('automation.js') });
  await page.locator('#btn-control-center').click();
  return page;
}

/** Deliver complete session rows at consecutive watermarks through the live subscription. */
async function deliver(page, seq, rows) {
  await page.evaluate(({ seq, rows }) => window.deliver({
    schemaVersion: 1, kind: seq === 1 ? 'snapshot' : 'delta', eventId: String(seq),
    fromSeq: seq === 1 ? 0 : seq, toSeq: seq,
    cursor: { generation: 'local', scope: 'all', aclVersion: 'one', watermark: seq },
    rows: rows.map(row => ({
      id: row.turnId, sessionId: row.conversationId, projectId: row.conversationId, rowVersion: seq,
      updatedAt: seq, controls: [], approvals: [], questions: [], tools: [], waiting: false, ...row,
    })),
  }), { seq, rows });
}

test('live list keeps both project states accessible alongside phases and targets the selected turn', async t => {
  const page = await panel(t);
  assert.deepEqual(await page.evaluate(() => window.since),
    { mission: { scope: 'all' }, cursor: null, live: true });
  const alpha = { conversationId: 'alpha', turnId: 'first', title: '甲项目', state: 'waiting', waiting: true,
    phase: 'awaiting_approval', approvals: [{ name: '写入', summary: '新增测试' }] };
  const pause = { action: 'pause', conversationId: 'beta', turnId: 'second', resourceId: 'second', expectedVersion: 'b'.repeat(64) };
  const beta = { conversationId: 'beta', turnId: 'second', title: '乙项目', state: 'running', phase: 'streaming', controls: [pause] };
  await deliver(page, 1, [beta, alpha]);
  const list = page.locator('#automation-mission .automation-list');
  const a = list.locator('[data-mission-row="alpha"]');
  const b = list.locator('[data-mission-row="beta"]');
  await b.getByText('输出中', { exact: true }).waitFor();
  assert.equal(await b.getByText('执行中', { exact: true }).isVisible(), true, 'streaming still has a running state');
  assert.equal(await b.getByText('输出中', { exact: true }).isVisible(), true);
  assert.equal(await a.getByText('等待处理', { exact: true }).isVisible(), true);
  assert.equal(await a.getByText('等待审批', { exact: true }).isVisible(), true);
  assert.equal(await list.getByRole('button', { name: /等待处理/ }).count(), 1);
  assert.deepEqual(await list.locator('strong').evaluateAll(titles => titles.filter(title => {
    const rect = title.getBoundingClientRect();
    return title.scrollWidth <= title.clientWidth && document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === title;
  }).map(title => title.textContent)), ['甲项目', '乙项目']);
  const height = await b.evaluate(row => row.offsetHeight);
  await b.getByRole('button', { name: /执行中/ }).click();
  await page.getByRole('button', { name: '暂停', exact: true }).click();
  await page.getByText('操作已执行。', { exact: true }).waitFor();
  const actions = await page.evaluate(() => window.actions);
  assert.equal(actions.length, 1);
  assert.deepEqual(actions[0].scope, { scope: 'all' });
  const { idempotencyKey, ...target } = actions[0].command;
  assert.ok(idempotencyKey);
  assert.deepEqual(target, pause);
  await deliver(page, 2, [{ ...beta, operatorPause: 'requested', controls: [] }]);
  assert.equal(await b.getByText('正在暂停', { exact: true }).isVisible(), true);
  assert.doesNotMatch(await b.innerText(), /执行中/);
  await deliver(page, 3, [{ ...beta, operatorPause: 'paused', phase: 'paused', controls: [] }]);
  assert.equal(await b.getByText('已暂停', { exact: true }).count(), 1);
  await deliver(page, 4, [{ ...beta, phase: 'running' }]);
  assert.equal(await b.getByText('执行中', { exact: true }).count(), 1);
  assert.doesNotMatch(await b.innerText(), /暂停|输出中/);
  assert.equal(await b.evaluate(row => row.offsetHeight), height);
  assert.equal(await b.getByRole('button').getAttribute('aria-pressed'), 'true');
  assert.equal(await a.getByText('等待处理', { exact: true }).isVisible(), true);
});
