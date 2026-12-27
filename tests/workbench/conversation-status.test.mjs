/** Exercise conversation status in Chromium through Workbench bootstrap and SSE. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { createEventBus, loadSettings } from '../../src/chat/store.ts';
import { localChromium } from '../../src/workbench/preview-chromium.ts';
import { startWorkbench } from '../../src/workbench/server.ts';
import { tmpRoot } from '../helpers/platform.ts';
import { requirePlaywrightRoot } from './playwright-root.mjs';

test('Chromium sidebar reads opt-in status from bootstrap and the live stream and refreshes after toggling', async () => {
  const root = mkdtempSync(join(tmpRoot, 'sidebar-status-'));
  const project = join(root, 'project');
  mkdirSync(project);
  const bus = createEventBus();
  const settings = loadSettings(join(root, 'runtime'), bus);
  settings.update({ features: { conversationStatus: true } });
  const conversations = new Map();
  const approval = { kind: 'approval', requestId: 'approval-id', turnId: 'decision-turn' };
  const question = { kind: 'question', requestId: 'question-id', turnId: 'decision-turn' };
  const seed = (id, lastStatus, statusView) => conversations.set(id, {
    id, project, title: id, origin: 'user', updatedAt: '2026-12-10T08:00:00.000Z', lastStatus,
    ...(statusView ? { statusView } : {}),
  });
  seed('finished', 'idle', { kind: 'done' });
  seed('without-projection', 'idle');
  seed('running', 'running', { kind: 'running' });
  seed('approval', 'awaiting-approval', { kind: 'awaiting-approval', decisions: [approval] });
  seed('question', 'awaiting-answer', { kind: 'awaiting-answer', decisions: [question] });
  seed('both', 'awaiting-approval', { kind: 'awaiting-answer', decisions: [approval, question] });
  seed('errored', 'error', { kind: 'error' });
  const view = ({ statusView, ...record }) => settings.get().features.conversationStatus && statusView
    ? { ...record, statusView } : record;
  const chat = {
    engine: {
      listConversations: () => [...conversations.values()].map(view),
      getConversation: id => ({ conversation: view(conversations.get(id)), turns: [] }),
    },
    settings, bus, models: { list: () => [] }, skills: { list: () => [] },
  };
  let board, browser;
  try {
    board = await startWorkbench({}, { port: 0, chat });
    const tools = requirePlaywrightRoot();
    const { chromium } = await import(pathToFileURL(join(tools, 'playwright/node_modules/playwright/index.mjs')));
    const executablePath = localChromium();
    assert.ok(executablePath, 'Expected the installed local Chromium headless shell');
    browser = await chromium.launch({ executablePath });
    const page = await browser.newPage({ viewport: { width: 1300, height: 820 } });
    page.setDefaultTimeout(5000);
    const origin = new URL(board.url).origin;
    await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.goto(board.url);
    await page.locator('#conn.open').waitFor();

    const row = id => page.locator(`#conv-list .conv[data-id="${id}"]`);
    const badge = (id, text) => row(id).locator('.conv-status').getByText(text, { exact: true });
    await badge('finished', '已完成').waitFor();
    await badge('running', '进行中').waitFor();
    await badge('approval', '待审批').waitFor();
    assert.ok((await row('approval').getAttribute('aria-label')).includes('等你决定 · 待审批'));
    await badge('question', '待回答').waitFor();
    assert.ok((await row('question').getAttribute('aria-label')).includes('等你决定 · 待回答'));
    await badge('both', '审批/回答').waitFor();
    assert.ok((await row('both').getAttribute('aria-label')).includes('等你决定 · 待审批、待回答'));
    await badge('errored', '错误').waitFor();
    assert.equal(await row('without-projection').locator('.conv-status').count(), 0);

    seed('running', 'idle', { kind: 'idle' });
    bus.emit({ type: 'conversation', conversation: view(conversations.get('running')) });
    await row('running').locator('.conv-status').waitFor({ state: 'hidden' });
    assert.equal(await row('running').getAttribute('data-status'), 'idle');

    settings.update({ features: { conversationStatus: false } });
    await badge('approval', '等待确认').waitFor();
    await badge('question', '等待回答').waitFor();
    await badge('finished', '已完成').waitFor({ state: 'hidden' });
    seed('finished', 'idle', { kind: 'idle' });
    seed('running', 'idle', { kind: 'done' });
    // The settings POST can update the page before its SSE event arrives.
    await page.evaluate(() => { window.H.state.settings.features.conversationStatus = true; });
    settings.update({ features: { conversationStatus: true } });
    await badge('running', '已完成').waitFor();
    await badge('question', '待回答').waitFor();
    assert.ok((await row('question').getAttribute('aria-label')).includes('等你决定 · 待回答'));
    assert.equal(await badge('finished', '已完成').count(), 0);
  } finally {
    await browser?.close();
    await board?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
