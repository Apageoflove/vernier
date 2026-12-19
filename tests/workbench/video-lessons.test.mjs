import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { requirePlaywrightRoot } from './playwright-root.mjs';
import { localChromium } from '../../src/workbench/preview-chromium.ts';
import { startWorkbench } from '../../src/workbench/server.ts';
import { openChatStore } from '../../src/chat/store.ts';
import { videoLessons } from '../../src/chat/video-lessons.ts';
import { memoryEntries } from '../../src/chat/memory.ts';
import { tmpRoot } from '../helpers/platform.ts';

test('final card approves and rejects individual QA lessons and restores decisions after reload', async () => {
  const runtime = mkdtempSync(join(tmpRoot, 'qa-card-'));
  const store = openChatStore(runtime);
  const slug = 'sample';
  const dir = join(runtime, slug);
  const conversation = { id: 'c', title: '合成 QA 审批', mode: 'build', project: dir, origin: 'user', updatedAt: new Date().toISOString() };
  const block = { kind: 'video_preview', id: 'final', stage: 'final', decision: 'approved', slug, dir };
  const turns = [{ id: 't', conversationId: 'c', userText: '合成视频', status: 'done', attachments: [], blocks: [block] }];
  mkdirSync(join(dir, 'qa'), { recursive: true });
  writeFileSync(join(dir, 'qa', 'lessons-proposed.md'), '- 复核片头。\n- 复核片尾。');
  store.setState('video:project:' + slug, { conversationId: 'c', dir, slug });
  const chat = { engine: { listConversations: () => [conversation], getConversation: () => ({ conversation, turns }) },
    settings: { get: () => ({ bot: { channels: [] } }) }, models: { list: () => [] }, skills: { list: () => [] },
    bus: { since: () => [], subscribe: () => () => {} }, videoLessons: videoLessons(runtime, store, () => runtime) };
  const board = await startWorkbench({}, { port: 0, chat });
  let browser;
  try {
    const { chromium } = await import(pathToFileURL(join(requirePlaywrightRoot(), 'playwright/node_modules/playwright/index.mjs')));
    browser = await chromium.launch({ executablePath: localChromium() });
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const open = async () => {
      await page.getByText(conversation.title, { exact: true }).first().click();
      await page.getByText('审核 QA 经验建议', { exact: true }).first().click();
    };
    await page.goto(board.url);
    await open();
    const cost = page.locator('.video-card .vp-meta').first();
    assert.match(await cost.innerText(), /实际费用待核对/);
    assert.doesNotMatch(await cost.innerText(), /已花费 0/);
    await page.getByRole('button', { name: '拒绝', exact: true }).last().click();
    await page.getByText('已拒绝', { exact: true }).first().waitFor();
    assert.equal(memoryEntries(runtime).memory.entries.length, 0);
    await page.getByRole('button', { name: '同意写入长期记忆' }).first().click();
    await page.getByText('已同意', { exact: true }).first().waitFor();
    await page.reload();
    await open();
    await page.getByText('已同意', { exact: true }).first().waitFor();
    await page.getByText('已拒绝', { exact: true }).first().waitFor();
    assert.deepEqual(memoryEntries(runtime).memory.entries.map(e => e.text), ['复核片头。']);
  } finally {
    await browser?.close();
    await board.close();
    store.db.close();
    rmSync(runtime, { recursive: true, force: true });
  }
});
