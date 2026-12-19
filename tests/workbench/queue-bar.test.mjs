/* Exercise the real Workbench queue routes and SSE in Chromium without starting a model. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createEventBus, loadSettings } from '../../src/chat/store.ts';
import { editSteer, markAcknowledged, reorderSteer, withdrawSteer } from '../../src/chat/steer-queue.ts';
import { localChromium } from '../../src/workbench/preview-chromium.ts';
import { startWorkbench } from '../../src/workbench/server.ts';
import { tmpRoot } from '../helpers/platform.ts';
import { requirePlaywrightRoot } from './playwright-root.mjs';

const first = 'queue-first';
const other = 'queue-other';
const firstTitle = '队列测试会话';
const otherTitle = '另一个队列会话';
const liveId = 'running-turn';
const at = '2026-12-10T12:00:00.000Z';
const unusualId = 'steer ["first"]';
const original = '  原始待编辑文本\n\n  第二行 ';
const editorDraft = '  继续输入的草稿\n  ';
const picture = { kind: 'image', name: 'queued.png', mime: 'image/png', width: 1, height: 1, reference: '@图片1',
  dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aOioAAAAASUVORK5CYII=' };

/** Give the durable queue an ID and text that differ from the transcript's legacy supplement. */
function entry(id, text, patch = {}) {
  return { id, text, conversationId: first, turnId: liveId, status: 'queued', mode: 'followUp',
    while: 'tool_gap', attachments: [], submittedAt: at, ...patch };
}

/** Delay a route or engine response without using a timing race. */
function gate() {
  return Promise.withResolvers();
}

/** Capture the actual route response and release it after a switch or competing event. */
async function holdQueueSnapshot(page, id) {
  const received = gate(), release = gate(), finished = gate();
  const url = `**/conversations/${id}/steer-queue`;
  const requesting = page.waitForRequest(url);
  await page.route(url, async route => {
    try {
      const response = await route.fetch({ timeout: 3500 });
      received.resolve();
      await release.promise;
      await route.fulfill({ response });
    } catch (error) {
      // A switch can abort the intercepted request after the host has sent its response.
      received.reject(error);
    } finally {
      finished.resolve();
    }
  }, { times: 1 });
  return { received: Promise.all([requesting, received.promise]), release: release.resolve, finished: finished.promise };
}

/** Start actual Workbench HTTP and SSE over the queue's pure reducers and synthetic turns. */
async function withWorkbench({ enabled = true, entries = [], holdEvents = false }, run) {
  const root = mkdtempSync(join(tmpRoot, 'queue-bar-'));
  const runtime = join(root, 'runtime');
  const project = join(root, 'project');
  mkdirSync(join(runtime, 'chat'), { recursive: true });
  mkdirSync(project);
  const filePath = join(project, 'draft-file.txt');
  const conversations = [
    { id: first, title: firstTitle, project, mode: 'build', origin: 'user', updatedAt: at },
    { id: other, title: otherTitle, project, mode: 'build', origin: 'user', updatedAt: at },
  ];
  const live = { id: liveId, conversationId: first, status: 'running', userText: '正在进行的轮次',
    startedAt: at, attachments: [], blocks: [], undone: false,
    messages: [{ id: 'legacy-not-a-queue-id', kind: 'followUp', text: '旧版补充', at }] };
  const queues = new Map([[first, entries.map(item => ({ ...item, attachments: item.attachments.map(a =>
    a.kind === 'file' ? { ...a, path: filePath } : a) }))], [other, [entry(unusualId, '另一会话独立条目', { conversationId: other })]]]);
  const bus = createEventBus();
  const settings = loadSettings(runtime);
  if (enabled) settings.update({ features: { queueBar: true } });
  const requests = [];
  const eventGate = gate();
  let delayedWithdraw;
  let lastSend;
  const chat = {
    engine: {
      listConversations: () => conversations,
      // The footer otherwise collapses on a delayed 404 between pointer positioning and mousedown.
      ledger: () => [],
      getConversation: id => ({ conversation: conversations.find(c => c.id === id), turns: id === first ? [live] : [] }),
      steerQueue: id => queues.get(id),
      withdrawSteer: async (id, steerId) => {
        if (delayedWithdraw) {
          const wait = delayedWithdraw;
          delayedWithdraw = null;
          await wait.promise;
        }
        const result = withdrawSteer(queues.get(id), steerId, at);
        queues.set(id, result.entries);
        bus.emit({ type: 'steer_withdrawn', conversationId: id, payload: { steerId, turnId: result.entry.turnId } });
        return true;
      },
      editSteer: async (id, steerId, patch) => {
        const result = editSteer(queues.get(id), steerId, patch);
        queues.set(id, result.entries);
        return result.entry;
      },
      reorderSteer: async (id, orderedIds) => {
        const result = reorderSteer(queues.get(id), orderedIds);
        queues.set(id, result.entries);
        bus.emit({ type: 'steer_reordered', conversationId: id, payload: { turnId: liveId, orderedIds, moved: result.moved.length } });
        return result.moved.length;
      },
      send: async (id, input) => {
        lastSend = { id, input };
        return live;
      },
    },
    settings: { get: settings.get, update: patch => {
      const next = settings.update(patch);
      bus.emit({ type: 'settings', settings: next });
      return next;
    } },
    bus, models: { list: () => [] }, skills: { list: () => [] },
  };
  let board, browser;
  try {
    board = await startWorkbench({}, { port: 0, chat });
    const tools = requirePlaywrightRoot();
    const { chromium } = await import(pathToFileURL(join(tools, 'playwright/node_modules/playwright/index.mjs')));
    const executablePath = localChromium();
    assert.ok(executablePath, 'Local Chromium is required for queue-bar coverage');
    browser = await chromium.launch({ executablePath, args: [`--disk-cache-dir=${join(root, 'cache')}`] });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(3500);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const origin = new URL(board.url).origin;
    await page.addInitScript(path => {
      window.harnessDesktop = { getPathForFile: () => path };
      window.queueEvents = [];
      window.addEventListener('harness:event', ({ detail }) => {
        window.queueEvents.push({ type: detail.type, steerId: detail.payload?.steerId,
          enabledBeforeReducer: window.H.state.settings?.features?.queueBar === true });
      });
    }, filePath);
    await page.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname.startsWith('/api/explorer/')) return route.fulfill({ json: {} });
      if (url.pathname === '/api/chat/events' && holdEvents) await eventGate.promise;
      return route.continue();
    });
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      const match = /^\/api\/chat\/conversations\/([^/]+)\/(steer-[\w-]+)$/.exec(path);
      if (match) requests.push({ id: decodeURIComponent(match[1]), action: match[2], method: request.method(), body: request.postDataJSON() });
    });
    await page.goto(board.url);
    await page.getByText(firstTitle, { exact: true }).first().click();
    await page.getByText(live.userText, { exact: true }).waitFor();
    if (!holdEvents) await page.locator('#conn.open').waitFor();
    await run({ page, bus, queues, requests, filePath, connect: eventGate.resolve,
      sent: () => lastSend,
      delayWithdraw() {
        delayedWithdraw = gate();
        return delayedWithdraw.resolve;
      } });
    assert.deepEqual(errors, [], 'queue interactions must not throw in the browser');
  } finally {
    eventGate.resolve();
    await browser?.close();
    await board?.close();
    const resolved = realpathSync(root);
    assert.equal(dirname(resolved), realpathSync(tmpRoot), 'cleanup is limited to this queue-bar fixture directory');
    rmSync(resolved, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** Find a durable item by displayed text without using the ID as a CSS selector. */
function item(page, text) {
  return page.locator('#send-queue').getByRole('listitem').filter({
    has: page.locator('.send-queue-text').getByText(text, { exact: true }),
  });
}

/** Find one native queue action within its own entry. */
function button(row, name) {
  return row.getByRole('button', { name: new RegExp(`^${name}`) });
}

/** Submit a file through the composer's existing attachment entry point. */
async function attachDraftFile(page) {
  await page.locator('#file-input').setInputFiles({ name: 'draft-file.txt', mimeType: 'text/plain', buffer: Buffer.from('draft') });
  await page.locator('#attachments').getByText('draft-file.txt', { exact: true }).waitFor();
}

test('queue API uses the authorized POST routes and leaves the delivery window intact on edit', async () => {
  await withWorkbench({ entries: [entry(unusualId, '原窗口'), entry('second', '第二项')] },
    async ({ page, requests }) => {
      const result = await page.evaluate(async id => {
        const api = window.H.api;
        const snapshot = await api.steerQueue('queue-first');
        const edit = await api.editSteer('queue-first', id, { mode: 'steer' });
        const order = await api.reorderSteer('queue-first', ['second', id]);
        const withdrawal = await api.withdrawSteer('queue-first', id);
        return { snapshot, edit, order, withdrawal };
      }, unusualId);
      assert.equal(result.snapshot.entries[0].id, unusualId);
      assert.deepEqual([result.edit.entry.mode, result.edit.entry.while], ['steer', 'tool_gap']);
      assert.deepEqual(result.order, { moved: 2 });
      assert.deepEqual(result.withdrawal, { ok: true });
      assert.ok(requests.every(request => request.method === 'POST'));
      assert.deepEqual(requests.filter(request => request.action !== 'steer-queue').map(request => [request.action, request.body]), [
        ['steer-edit', { steerId: unusualId, mode: 'steer' }],
        ['steer-reorder', { orderedIds: ['second', unusualId] }],
        ['steer-withdraw', { steerId: unusualId }],
      ]);
    });
});

test('renders mutable host entries, reorders real nodes by keyboard, and reconciles SSE replay and ack', async () => {
  const queued = entry(unusualId, '宿主排队');
  const delivered = entry('delivered', '宿主引导', { status: 'delivered', mode: 'steer', while: 'compaction' });
  const requeued = entry('again', '中断后重排', { status: 'requeued' });
  const consumed = entry('consumed', '已消费', { status: 'acknowledged' });
  await withWorkbench({ entries: [queued, delivered, requeued, consumed, entry('gone', '已撤回', { status: 'withdrawn' })],
    holdEvents: true }, async ({ page, bus, queues, requests, connect }) => {
    const row = item(page, '宿主引导');
    await row.getByText('引导', { exact: true }).waitFor();
    assert.match(await row.textContent(), /仍可撤回.*压缩|压缩.*仍可撤回/);
    assert.match(await item(page, '宿主排队').textContent(), /排队.*等待本轮结束/);
    assert.match(await item(page, '中断后重排').textContent(), /重新排队/);
    assert.equal(await page.locator('#send-queue .send-queue-item').count(), 3);

    // A stale submitted event is replayed through the real SSE handler after the initial snapshot.
    const refreshed = page.waitForResponse(response => response.url().endsWith('/steer-queue'));
    bus.emit({ type: 'steer_submitted', conversationId: first, payload: {
      steerId: consumed.id, turnId: liveId, mode: consumed.mode, while: consumed.while, status: 'queued', text: consumed.text,
    } });
    connect();
    await refreshed;
    await page.waitForFunction(() => window.queueEvents.some(event => event.steerId === 'consumed'));
    assert.equal(await item(page, '已消费').count(), 0);

    const up = button(row, '上移');
    assert.equal(await up.getAttribute('type'), 'button');
    await up.evaluate(el => { window.originalQueueButton = el; });
    await up.press('Enter');
    const order = ['宿主引导', '宿主排队', '中断后重排'];
    await page.waitForFunction(expected => JSON.stringify([...document.querySelectorAll('#send-queue .send-queue-text')]
      .map(node => node.textContent)) === JSON.stringify(expected), order);
    assert.deepEqual(requests.find(call => call.action === 'steer-reorder')?.body, { orderedIds: [delivered.id, queued.id, requeued.id] });
    assert.equal(await up.evaluate(el => el === window.originalQueueButton && el === document.activeElement), true);

    const down = button(row, '下移');
    await down.evaluate(el => { window.originalDown = el; });
    await down.press('Space');
    await page.waitForFunction(() => document.querySelector('#send-queue .send-queue-text')?.textContent === '宿主排队');
    assert.equal(await down.evaluate(el => el === window.originalDown), true, 'a keyed move keeps the action node');
    assert.equal(await down.evaluate(el => el === document.activeElement), true, 'reordering preserves keyboard focus');
    assert.deepEqual(requests.filter(call => call.action === 'steer-reorder').at(-1)?.body, { orderedIds: [queued.id, delivered.id, requeued.id] });

    const reads = requests.length;
    bus.emit({ type: 'delta', conversationId: first, turnId: liveId, blockId: 'stream', delta: '普通流式文本' });
    await page.waitForFunction(() => window.queueEvents.some(event => event.type === 'delta'));
    assert.equal(requests.length, reads);
    assert.equal(await up.evaluate(el => el === window.originalQueueButton), true);
    assert.equal(await down.evaluate(el => el === document.activeElement), true);

    const held = await holdQueueSnapshot(page, first);
    queues.set(first, markAcknowledged(queues.get(first), delivered.id, at));
    bus.emit({ type: 'steer_acknowledged', conversationId: first,
      payload: { steerId: delivered.id, turnId: liveId, mode: delivered.mode, while: delivered.while } });
    try {
      await held.received;
      assert.equal(await button(row, '删除').isDisabled(), true);
      await button(row, '删除').evaluate(el => el.click());
      assert.equal(requests.some(request => request.action === 'steer-withdraw'), false);
    } finally { held.release(); }
    await held.finished;
    await row.waitFor({ state: 'detached' });
    assert.equal(await item(page, '宿主排队').count(), 1);
  });
});

test('native queue drag commits one host order, announces movement and rejects stale or foreign drops', async () => {
  await withWorkbench({ entries: [entry(unusualId, '甲'), entry('b', '乙'), entry('c', '丙')] },
    async ({ page, bus, requests }) => {
      const firstRow = item(page, '甲');
      const lastRow = item(page, '丙');
      await page.locator('#requirements-count').filter({ hasText: '0/0' }).waitFor();
      await firstRow.waitFor();
      assert.equal(await firstRow.evaluate(el => el.draggable), true);
      await firstRow.evaluate(el => {
        window.draggedRow = el;
        window.queueDrag = [];
        el.addEventListener('mousedown', event => { window.grabbedQueueRow = event.isTrusted; });
        for (const name of ['dragstart', 'drop', 'dragend']) {
          document.addEventListener(name, e => window.queueDrag.push([name, e.isTrusted, e.defaultPrevented]));
        }
      });
      // Chromium only reports dragover after the pointer moves again inside the target.
      await firstRow.locator('.send-queue-tag').hover();
      const to = await lastRow.locator('.send-queue-text').boundingBox();
      await page.mouse.down();
      assert.equal(await page.evaluate(() => window.grabbedQueueRow), true, 'native press must land on the source row');
      const x = to.x + to.width / 2, y = to.y + to.height / 2;
      await page.mouse.move(x, y, { steps: 12 });
      await page.mouse.move(x+2, y);
      await page.waitForFunction(() => document.querySelector('[data-steer-id="c"][style*="box-shadow"]'));
      await page.mouse.up();
      assert.deepEqual(await page.evaluate(() => window.queueDrag.slice(0, 2)), [['dragstart', true, false], ['drop', true, true]]);
      const order = page.locator('#send-queue .send-queue-text');
      await page.waitForFunction(() => document.querySelectorAll('#send-queue .send-queue-text')[2]?.textContent === '甲');
      assert.deepEqual(await order.allTextContents(), ['乙', '丙', '甲']);
      assert.equal(await firstRow.evaluate(el => el === window.draggedRow), true);
      await page.getByRole('status').filter({ hasText: /甲.*第 3 项/ }).waitFor({ state: 'attached' });
      const moves = () => requests.filter(call => call.action === 'steer-reorder').map(call => call.body.orderedIds);
      assert.deepEqual(moves(), [['b', 'c', unusualId]]);
      const transfer = await page.evaluateHandle(() => new DataTransfer());
      await lastRow.dispatchEvent('drop', { dataTransfer: transfer });
      const snapshot = await holdQueueSnapshot(page, first);
      try {
        await firstRow.dispatchEvent('dragstart', { dataTransfer: transfer });
        bus.emit({ type: 'steer_requeued', conversationId: first, payload: { steerId: unusualId, turnId: liveId } });
        await snapshot.received;
        await lastRow.dispatchEvent('drop', { dataTransfer: transfer });
      } finally { snapshot.release(); }
      await snapshot.finished;
      await page.waitForFunction(() => document.querySelector('#send-queue [draggable=true]'));
      await lastRow.dispatchEvent('drop', { dataTransfer: transfer });
      await transfer.dispose();
      assert.deepEqual(moves(), [['b', 'c', unusualId]]);
    });
});

test('moves back exact text and round-trips attachments, and leaves a private video on the host', async () => {
  const text = original + '@图片1 ';
  await withWorkbench({ entries: [
    entry(unusualId, text, { attachments: [{ kind: 'file', path: 'fixture path' }, picture] }),
    entry('private-video', '含私有视频', { attachments: [{ kind: 'video', name: 'clip.mp4', videoRef: 'private-ref', frames: [] }] }),
  ] }, async ({ page, requests, filePath, sent }) => {
    const input = page.locator('#input');
    const video = item(page, '含私有视频');
    const file = item(page, '原始待编辑文本 第二行 @图片1');
    await video.getByText(/视频附件.*无法完整恢复/).waitFor();
    assert.equal(await button(video, '移回编辑').isDisabled(), true);
    assert.equal(requests.filter(call => call.action === 'steer-withdraw').length, 0);

    await input.fill(' \n ');
    assert.equal(await button(file, '移回编辑').isDisabled(), true, 'whitespace is still an existing draft');
    assert.equal(await input.inputValue(), ' \n ');
    await input.fill('');
    await button(file, '移回编辑').press('Space');
    await file.waitFor({ state: 'detached' });
    await page.waitForFunction(text => document.querySelector('#input').value === text, text);
    await page.locator('#attachments').getByText('draft-file.txt', { exact: true }).waitFor();
    const restoredImage = page.locator('#attachments').getByRole('group', { name: /@图片1.*queued\.png.*1×1/ });
    await restoredImage.getByRole('button', { name: /@图片1.*queued\.png/ }).waitFor();
    assert.match(await restoredImage.locator('img').getAttribute('src'), /^blob:/);
    assert.equal(await input.evaluate(el => el === document.activeElement), true);
    const sentResponse = page.waitForResponse(response => response.url().endsWith('/send'));
    await input.press('Enter');
    assert.equal((await sentResponse).ok(), true);
    assert.deepEqual(sent()?.input.attachments, [{ kind: 'file', path: filePath }, picture]);
    assert.equal(sent()?.input.text, text);
    assert.equal(await video.count(), 1);
    assert.deepEqual(requests.filter(call => call.action === 'steer-withdraw').map(call => call.body), [{ steerId: unusualId }]);
  });
});

test('keeps a draft and attachment typed during withdrawal and offers the returned text once the draft is empty', async () => {
  await withWorkbench({ entries: [entry(unusualId, original)] }, async ({ page, delayWithdraw, queues }) => {
    const latestText = '  另一窗口刚改过的队列文本\n  ';
    const input = page.locator('#input');
    const file = item(page, '原始待编辑文本 第二行');
    const release = delayWithdraw();
    const requested = page.waitForRequest(request => request.url().endsWith('/steer-withdraw'));
    try {
      await button(file, '移回编辑').click();
      await requested;
      await input.fill(editorDraft);
      await attachDraftFile(page);
      queues.set(first, editSteer(queues.get(first), unusualId, { text: latestText }).entries);
    } finally { release(); }
    const restore = page.locator('#send-queue').getByRole('button', { name: '恢复已取回的草稿', exact: true });
    await restore.waitFor();
    assert.equal(await input.inputValue(), editorDraft);
    assert.equal(await page.locator('#attachments').getByText('draft-file.txt', { exact: true }).count(), 1);
    assert.equal(await restore.isDisabled(), true);
    await input.fill('');
    assert.equal(await restore.isDisabled(), true, 'attachment alone keeps the draft occupied');
    await page.locator('#attachments').getByRole('button', { name: /移除/ }).click();
    await restore.press('Enter');
    assert.equal(await input.inputValue(), latestText);
    await restore.waitFor({ state: 'detached' });
  });
});

test('edits and deletes by real ID, and a rejected operation re-reads the host without touching the draft', async () => {
  await withWorkbench({ entries: [entry(unusualId, '改为引导'), entry('consuming', '正在消费')] },
    async ({ page, requests, queues }) => {
      const input = page.locator('#input');
      await input.fill(editorDraft);
      await attachDraftFile(page);
      const edited = item(page, '改为引导');
      const consuming = item(page, '正在消费');
      await button(edited, '改为引导').click();
      await edited.getByText('引导', { exact: true }).waitFor();
      assert.equal(queues.get(first)[0].while, 'tool_gap');
      assert.deepEqual(requests.find(call => call.action === 'steer-edit')?.body, { steerId: unusualId, mode: 'steer' });

      queues.set(first, markAcknowledged(queues.get(first), 'consuming', at));
      const refused = page.waitForResponse(response => response.url().endsWith('/steer-withdraw') && response.status() === 409);
      await button(consuming, '删除').click();
      await refused;
      await page.getByText('这条消息已经送达模型，无法撤回', { exact: true }).waitFor();
      await consuming.waitFor({ state: 'detached' });
      assert.equal(await page.getByText('已删除队列条目', { exact: true }).count(), 0);
      const lastWithdraw = requests.findIndex(call => call.action === 'steer-withdraw');
      assert.ok(requests.slice(lastWithdraw + 1).some(call => call.action === 'steer-queue'));
      assert.equal(await input.inputValue(), editorDraft);
      assert.equal(await page.locator('#attachments').getByText('draft-file.txt', { exact: true }).count(), 1);

      await button(edited, '删除').press('Enter');
      await edited.waitFor({ state: 'detached' });
      assert.equal(queues.get(first).find(row => row.id === unusualId).status, 'withdrawn');
      assert.equal(await input.inputValue(), editorDraft);
    });
});

test('drops stale reads across conversation changes and reset, and does not write a late withdrawal into the new draft', async () => {
  await withWorkbench({ entries: [entry(unusualId, original)] }, async ({ page, bus, delayWithdraw }) => {
    const input = page.locator('#input');
    const own = item(page, '原始待编辑文本 第二行');
    await own.waitFor();
    const held = await holdQueueSnapshot(page, first);
    bus.emit({ type: 'steer_requeued', conversationId: first, payload: { steerId: unusualId, turnId: liveId } });
    try {
      await held.received;
      await page.getByText(otherTitle, { exact: true }).first().click();
      await item(page, '另一会话独立条目').waitFor();
      await page.locator('#btn-new').click();
      await input.fill('新会话草稿');
    } finally { held.release(); }
    await held.finished;
    assert.equal(await page.locator('#send-queue').isHidden(), true);
    assert.equal(await input.inputValue(), '新会话草稿');

    await page.getByText(firstTitle, { exact: true }).first().click();
    const release = delayWithdraw();
    const requested = page.waitForRequest(request => request.url().endsWith('/steer-withdraw'));
    const response = page.waitForResponse(result => result.url().endsWith('/steer-withdraw'));
    try {
      await button(own, '移回编辑').click();
      await requested;
      await page.getByText(otherTitle, { exact: true }).first().click();
      await item(page, '另一会话独立条目').waitFor();
      await input.fill(editorDraft);
    } finally { release(); }
    assert.equal((await response).ok(), true);
    await page.getByText(firstTitle, { exact: true }).first().click();
    const restore = page.locator('#send-queue').getByRole('button', { name: '恢复已取回的草稿', exact: true });
    await restore.press('Enter');
    assert.equal(await input.inputValue(), original);
    await page.getByText(otherTitle, { exact: true }).first().click();
    assert.equal(await input.inputValue(), editorDraft);
    await item(page, '另一会话独立条目').waitFor();
  });
});

test('a withdrawal completed in another conversation recovers the host revision only after a fresh snapshot', async () => {
  await withWorkbench({ entries: [entry(unusualId, original)] }, async ({ page, queues, delayWithdraw }) => {
    const release = delayWithdraw();
    const updated = '  修订过的原会话文本\n保留空白  ';
    const withdrawn = page.waitForResponse(response => response.url().endsWith('/steer-withdraw'));
    const requested = page.waitForRequest(request => request.url().endsWith('/steer-withdraw'));
    try {
      await button(item(page, '原始待编辑文本 第二行'), '移回编辑').click();
      await requested;
      await page.getByText(otherTitle, { exact: true }).first().click();
      await item(page, '另一会话独立条目').waitFor();
      await page.locator('#input').fill(editorDraft);
      queues.set(first, editSteer(queues.get(first), unusualId, { text: updated }).entries);
    } finally { release(); }
    assert.equal((await withdrawn).ok(), true);
    const snapshot = await holdQueueSnapshot(page, first);
    const restore = page.getByRole('button', { name: '恢复已取回的草稿', exact: true });
    try {
      await page.getByText(firstTitle, { exact: true }).first().click();
      await snapshot.received;
      assert.equal(await page.locator('#input').inputValue(), '');
      assert.equal(await restore.count() === 0 || await restore.isDisabled(), true);
    } finally { snapshot.release(); }
    await snapshot.finished;
    await restore.press('Enter');
    assert.equal(await page.locator('#input').inputValue(), updated);
    await page.getByText(otherTitle, { exact: true }).first().click();
    assert.equal(await page.locator('#input').inputValue(), editorDraft);
  });
});

test('hot settings are applied after the reducer and disabling preserves the legacy queue with zero new queue requests', async () => {
  await withWorkbench({ enabled: false, entries: [entry(unusualId, '开关开启后可见')] }, async ({ page, bus, requests }) => {
    const legacy = item(page, '旧版补充');
    const enabled = item(page, '开关开启后可见');
    await legacy.waitFor();
    assert.equal(await legacy.getByRole('button').count(), 0);
    assert.deepEqual(requests, []);
    const input = page.locator('#input');
    await input.fill(editorDraft);
    assert.ok(await page.evaluate(() => window.H.api.settings({ features: { queueBar: true } })));
    await enabled.waitFor();
    assert.equal(await legacy.count(), 0);
    assert.equal(await input.inputValue(), editorDraft);
    const observed = await page.evaluate(() => window.queueEvents.find(event => event.type === 'settings'));
    assert.equal(observed.enabledBeforeReducer, false);

    const held = await holdQueueSnapshot(page, first);
    bus.emit({ type: 'steer_delivered', conversationId: first,
      payload: { steerId: unusualId, turnId: liveId, mode: 'followUp', while: 'tool_gap' } });
    try {
      await held.received;
      await page.evaluate(() => window.H.api.settings({ features: { queueBar: false } }));
      await legacy.waitFor();
    } finally { held.release(); }
    await held.finished;
    const count = requests.length;
    bus.emit({ type: 'steer_requeued', conversationId: first, payload: { steerId: unusualId, turnId: liveId } });
    await page.waitForFunction(() => window.queueEvents.some(event => event.type === 'steer_requeued'));
    await page.getByText(otherTitle, { exact: true }).first().click();
    await page.getByText(firstTitle, { exact: true }).first().click();
    await legacy.waitFor();
    assert.equal(await enabled.count(), 0);
    assert.equal(await input.inputValue(), editorDraft);
    assert.equal(requests.length, count);
  });
});
