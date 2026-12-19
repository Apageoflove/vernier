import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { createEventBus } from '../../src/chat/events.ts';
import { startWorkbench } from '../../src/workbench/server.ts';
import { requirePlaywrightRoot } from './playwright-root.mjs';
import { localChromium } from '../../src/workbench/preview-chromium.ts';

test('composer opens compaction status and configured threshold with unknown measurements', async () => {
  const conversation = { id: 'compact-ui', title: '压缩入口验证', project: process.cwd(), origin: 'user', updatedAt: new Date().toISOString(),
    modelId: 'local/test', compactionPolicy: { modelId: 'local/test', enabled: true, percent: 80, thresholdTokens: null },
    compaction: { status: 'timeout', reason: 'manual', attempts: 3, successes: 1, at: new Date().toISOString(), tokensBefore: null, estimatedTokensAfter: null } };
  const bus = createEventBus();
  let calls = 0;
  const chat = { engine: { compact(id) {
      assert.equal(id, conversation.id);
      calls++;
      conversation.compactionPolicy.thresholdTokens = 64000;
      Object.assign(conversation.compaction, { status: 'success', attempts: 4, successes: 2, tokensBefore: 70000, estimatedTokensAfter: 15000 });
      bus.emit({ type: 'conversation', conversation });
    }, listConversations: () => [conversation], getConversation: () => ({ conversation, turns: [] }) },
    settings: { get: () => ({ bot: { channels: [] }, compaction: { enabled: true, thresholdPercent: 80 } }) },
    models: { list: () => [] }, skills: { list: async () => [] }, bus };
  const board = await startWorkbench({}, { port: 0, chat });
  let browser;
  try {
    const { chromium } = await import(pathToFileURL(join(requirePlaywrightRoot(), 'playwright/node_modules/playwright/index.mjs')));
    browser = await chromium.launch({ executablePath: localChromium() });
    const page = await browser.newPage();
    await page.goto(board.url);
    await page.getByText(conversation.title, {exact:true}).first().click();
    await page.locator('#ctx-ring').click({ timeout: 3000 });
    const text = await page.locator('#compact-info:popover-open').innerText({ timeout: 3000 });
    await Promise.all([page.waitForResponse(r => r.url().endsWith('/compact')), page.locator('#run-compact').click()]);
    await page.getByText(/尝试 4 次/).waitFor();
    const refreshed = await page.locator('#compact-info:popover-open').innerText();
    assert.equal(calls, 1);
    assert.match(refreshed, /生效 token 门槛 64,?000/);
    assert.match(refreshed, /最近.*手动.*成功/);
    assert.match(refreshed, /尝试 4 次.*成功 2 次/);
    const index = await page.locator('#compact-index').innerText();
    const usage = await page.locator('#compact-status').innerText();
    assert.match(index, /目录窗口 未知/);
    assert.match(index, /设置门槛.*80%/);
    assert.doesNotMatch(index, /最近用量|压缩前估算/);
    assert.match(usage, /最近用量 未知/);
    assert.match(usage, /压缩前估算 70,?000/);
    assert.doesNotMatch(usage, /目录窗口|设置门槛/);
    assert.match(text, /触发用量.*未知/);
    assert.match(text, /最近.*手动.*超时/);
    assert.match(text, /尝试 3 次.*成功 1 次/);
    assert.match(text, /剩余.*未知/);
  } finally { await browser?.close(); await board.close(); }
});
