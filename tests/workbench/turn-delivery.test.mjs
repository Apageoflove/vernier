/* Exercise turn review, delivery evidence, and settings through Chromium and the real Workbench routes. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { createCheckpoints } from '../../src/chat/checkpoints.ts';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, loadSettings, openChatStore } from '../../src/chat/store.ts';
import { localChromium } from '../../src/workbench/preview-chromium.ts';
import { startWorkbench } from '../../src/workbench/server.ts';
import { tmpRoot } from '../helpers/platform.ts';
import { requirePlaywrightRoot } from './playwright-root.mjs';

const firstId = 'turn ["first"]';
const secondId = 'turn ["second"]';
const sharedPath = `src/${'nested-directory/'.repeat(16)}shared [view].js`;
const command = `node --test "<img src=x onerror=alert(1)>${'long-command-argument'.repeat(12)}"`;
const firstRequest = '第一轮提交';
const secondRequest = '第二轮提交';
const summaryText = '交付证据';
const reviewName = '审查本轮';

/** Give two turns identical filenames and block IDs with independently searchable patches. */
function change(path, after, extra) {
  return { kind: 'change', id: 'change ["shared"]', change: {
    path, line: 1, before: 'original', after, patch: `@@ -1 +1 @@\n-original\n+${after}`, ...extra,
  } };
}

/** Drive the actual local Workbench page and block traffic outside its origin. */
async function withReviewPage(chat, run) {
  const board = await startWorkbench({}, { port: 0, chat });
  let browser;
  try {
    const root = requirePlaywrightRoot();
    const { chromium } = await import(pathToFileURL(join(root, 'playwright/node_modules/playwright/index.mjs')));
    browser = await chromium.launch({ executablePath: localChromium() });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(5000);
    const origin = new URL(board.url).origin;
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/api/explorer/git') return route.fulfill({ json: {
        repository: true, staged: '', unstaged: '', untracked: ['git-only-scope-needle.txt'], truncated: false,
      } });
      return route.continue();
    });
    await page.goto(board.url);
    await page.locator('#conn.open').waitFor();
    await run(page);
  } finally {
    await browser?.close();
    await board.close();
  }
}

/** Run real Workbench HTTP, settings persistence and SSE over local synthetic turns. */
async function withWorkbench(features, run) {
  const root = mkdtempSync(join(tmpRoot, 'turn-delivery-'));
  const runtime = join(root, 'runtime');
  const project = join(root, 'project');
  const otherProject = join(root, 'other-project');
  mkdirSync(join(runtime, 'chat'), { recursive: true });
  mkdirSync(project);
  mkdirSync(otherProject);
  const startedAt = '2026-12-10T12:00:00.000Z';
  const endedAt = '2026-12-10T12:00:02.000Z';
  const firstConversation = { id: 'delivery', title: '轮次验收用例', project, mode: 'build', origin: 'user', updatedAt: endedAt };
  const otherConversation = { ...firstConversation, id: 'delivery-other', title: '另一个验收对话' };
  const turnDefaults = { conversationId: firstConversation.id, status: 'done', startedAt, endedAt, attachments: [], undone: false };
  const turns = [
    { ...turnDefaults, id: firstId, userText: firstRequest, blocks: [
      { kind: 'thinking', id: 'thinking:summary:fixture', text: '保留已展开的推理', startedAt, endedAt },
      change(sharedPath, 'older scope-needle'),
    ], verification: { state: 'failed', checks: [
      { toolId: 'failed-check', command, exitCode: 7 },
      { toolId: 'unknown-check', command: 'recorded command without status', exitCode: null },
    ] } },
    { ...turnDefaults, id: secondId, userText: secondRequest, blocks: [change(sharedPath, 'newer scope-needle')] },
    { ...turnDefaults, id: 'interrupted', userText: '已中断的轮次', status: 'incomplete', undone: true, outcome: 'unconfirmed',
      blocks: [change('src/interrupted.js', 'interrupted', { reverted: true })], verification: { state: 'unverified', checks: [] } },
    { ...turnDefaults, id: 'verified', userText: '有验证结论的轮次', verification: {
      state: 'passed', checks: [{ toolId: 'passing-check', command: 'node --test smoke.test.js', exitCode: 0 }],
    }, blocks: [] },
    { ...turnDefaults, id: 'command-only', userText: '只有命令记录的轮次', verification: {
      state: 'none', checks: [{ toolId: 'command-only-check', command: 'node --version', exitCode: 0 }],
    }, blocks: [] },
    { ...turnDefaults, id: 'live', userText: '流式轮次', status: 'running', endedAt: undefined,
      blocks: [{ kind: 'text', id: 'live-text', text: '传输前' }] },
  ];
  const otherTurn = { ...turnDefaults, conversationId: otherConversation.id, id: firstId, userText: '另一会话的同 ID 轮次',
    blocks: [change('src/other.js', 'unrelated result')] };
  const bus = createEventBus();
  const settings = loadSettings(runtime, bus);
  if (features) settings.update({ features });
  const chat = {
    engine: { listConversations: () => [firstConversation, otherConversation],
      getConversation: id => id === otherConversation.id ? { conversation: otherConversation, turns: [otherTurn] }
        : { conversation: firstConversation, turns } },
    settings, bus, models: { list: () => [] }, skills: { list: () => [] },
  };
  try {
    await withReviewPage(chat, async page => {
      await page.getByText(firstConversation.title, { exact: true }).first().click();
      const article = message => page.locator('article.turn').filter({ has: page.getByText(message, { exact: true }) });
      await article(firstRequest).waitFor();
      await run({ page, article, bus, settings, runtime, firstConversation, otherConversation, otherProject });
    });
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** Find the status line that counts matches in the currently visible change list. */
function matches(pane, text) {
  return pane.getByRole('status').filter({ hasText: text });
}

test('delivery flags default off and the existing change cards, reasoning, verification and search still work', async () => {
  await withWorkbench(undefined, async ({ page, article }) => {
    const first = article(firstRequest);
    const pane = page.locator('#pane-changes');
    await first.getByText('项目变更 · 1 个文件', { exact: true }).waitFor();
    assert.equal(await first.getByRole('button', { name: reviewName, exact: true }).count(), 0);
    assert.equal(await page.locator('.turn-delivery-receipt').count(), 0);
    await first.getByText('思考过程', { exact: true }).press('Enter');
    await first.getByText('保留已展开的推理', { exact: true }).waitFor();
    await first.getByText('验证详情', { exact: true }).press('Enter');
    await first.locator('.verification-evidence pre').filter({ hasText: '退出码 7' }).waitFor();
    await first.locator('.change-card').press('Enter');
    await pane.getByRole('heading', { name: '本对话的改动' }).waitFor();
    await pane.getByRole('searchbox', { name: '搜索本对话的差异' }).fill('scope-needle');
    await matches(pane, '1 / 2 条').waitFor();
    assert.equal(await pane.locator('.chg-turn .chg-file').count(), 3);
  });
});

test('review shows only the selected turn, restores all changes, and keeps search and single-file navigation', async () => {
  await withWorkbench({ turnReview: true }, async ({ page, article, firstConversation, otherConversation }) => {
    const first = article(firstRequest), second = article(secondRequest);
    const pane = page.locator('#pane-changes');
    const all = pane.getByRole('heading', { name: '本对话的改动', exact: true });
    const scoped = pane.getByRole('heading', { name: '本轮的改动', exact: true });
    const query = pane.getByRole('searchbox');
    const review = first.getByRole('button', { name: reviewName, exact: true });
    assert.equal(await page.locator('.turn-delivery-receipt').count(), 0, 'either flag can be used on its own');
    await first.locator('.change-card').click();
    await pane.getByRole('button', { name: '查看工作区 Git 差异' }).click();
    const gitFile = pane.getByText('git-only-scope-needle.txt');
    await gitFile.waitFor();
    const history = pane.getByRole('button', { name: '对话改动', exact: true });
    await history.press('Enter');
    await query.fill('scope-needle');
    await matches(pane, '1 / 2 条').waitFor();

    await review.press('Enter');
    await scoped.waitFor();
    assert.equal(await scoped.evaluate(el => el === document.activeElement), true);
    await matches(pane, '1 / 1 条').waitFor();
    assert.equal(await query.inputValue(), 'scope-needle');
    assert.equal(await query.getAttribute('aria-label'), '搜索本轮的差异');
    assert.equal(await pane.locator('.chg-turn .chg-file').count(), 1);
    assert.equal(await pane.locator('.chg-turn .add .code').textContent(), 'older scope-needle');
    await pane.getByRole('button', { name: '查看工作区 Git 差异' }).press('Enter');
    await gitFile.waitFor();
    await history.press('Enter');
    await matches(pane, '1 / 1 条').waitFor();
    await page.setViewportSize({ width: 620, height: 820 });
    // Chromium can resolve setViewportSize before ResizeObserver has updated focus boundaries.
    await page.locator('#app.review-overlay #center[inert]').waitFor({state:'attached'});
    assert.equal(await first.locator('.change-card').evaluate(el => el.closest('[inert]') !== null), true);
    const fileSummary = pane.locator('.chg-turn .chg-file > summary');
    assert.equal(await fileSummary.locator('.path').getAttribute('title'), sharedPath);
    assert.equal(await fileSummary.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator('#app:not(.review-overlay) #center:not([inert])').waitFor({state:'attached'});
    const card = first.locator('.change-card');
    await card.focus();
    assert.equal(await card.evaluate(el => document.activeElement === el), true);
    await first.locator('.change-card').press('Enter');
    await pane.locator('.chg-turn .chg-file.flash').waitFor();
    await scoped.waitFor();

    await pane.getByRole('button', { name: '查看全部改动', exact: true }).press('Enter');
    await all.waitFor();
    assert.equal(await all.evaluate(el => el === document.activeElement), true);
    await matches(pane, '1 / 2 条').waitFor();
    assert.equal(await query.inputValue(), 'scope-needle');
    assert.equal(await pane.locator('.chg-turn .chg-file').count(), 3);
    await review.click();
    await second.locator('.change-card').press('Enter');
    await all.waitFor();
    assert.equal(await pane.locator('.chg-file.flash .add .code').textContent(), 'newer scope-needle');

    await review.click();
    await scoped.waitFor();
    await page.getByText(otherConversation.title, { exact: true }).first().click();
    await pane.getByText('other.js', { exact: true }).waitFor();
    await all.waitFor();
    assert.equal(await query.inputValue(), '');
    await page.getByText(firstConversation.title, { exact: true }).first().click();
    await matches(pane, '条').waitFor({ state: 'hidden' });
    await pane.locator('.chg-turn .chg-file').nth(2).waitFor();
    await all.waitFor();
  });
});

test('delivery evidence discloses recorded outcomes, commands, missing evidence and undo at a narrow width', async () => {
  await withWorkbench({ deliverySummary: true }, async ({ page, article }) => {
    await page.setViewportSize({ width: 620, height: 820 });
    assert.equal(await article(firstRequest).getByRole('button', { name: reviewName, exact: true }).count(), 0);
    const receipt = message => article(message).locator('details.turn-delivery-receipt');
    const failed = receipt(firstRequest);
    await failed.locator('summary').filter({ hasText: summaryText }).waitFor();
    assert.equal(await failed.evaluate(el => el.open), false);
    await failed.locator('summary').press('Enter');
    await failed.getByText('验证失败', { exact: true }).waitFor();
    await failed.getByText('退出码 7', { exact: true }).waitFor();
    await failed.getByText('退出码 未知', { exact: true }).waitFor();
    assert.equal(await failed.locator('code').first().textContent(), command);
    assert.equal(await failed.locator('img').count(), 0);
    await failed.getByText(/记录了 1 个文件的改动/).waitFor();
    assert.equal(await failed.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true, 'the command wraps inside the receipt');
    assert.equal(await article(firstRequest).locator('.verification-evidence').count(), 1);

    const missing = receipt(secondRequest);
    await missing.locator('summary').click();
    await missing.getByText('未记录验证证据', { exact: true }).waitFor();
    assert.doesNotMatch(await missing.textContent(), /已验收|验证通过/);

    const interrupted = receipt('已中断的轮次');
    await interrupted.locator('summary').click();
    await interrupted.getByText('未验证', { exact: true }).waitFor();
    await interrupted.getByText('结果待确认', { exact: true }).waitFor();
    await interrupted.getByText(/改动已撤销/).waitFor();
    await interrupted.getByText('运行中断', { exact: true }).waitFor();

    const passed = receipt('有验证结论的轮次');
    await passed.locator('summary').click();
    await passed.getByText('验证通过', { exact: true }).waitFor();
    await passed.getByText('退出码 0', { exact: true }).waitFor();

    const commandOnly = receipt('只有命令记录的轮次');
    await commandOnly.locator('summary').click();
    await commandOnly.getByText('退出码 0', { exact: true }).waitFor();
    await commandOnly.getByText('未记录验证结论', { exact: true }).waitFor();
    assert.doesNotMatch(await commandOnly.textContent(), /已验收|验证通过/);
    assert.equal(await receipt('流式轮次').count(), 0);
  });
});

test('the two settings persist independently and live updates preserve stream, open details, draft and search', async () => {
  await withWorkbench(undefined, async ({ page, article, bus, settings, runtime, firstConversation }) => {
    const first = article(firstRequest), live = article('流式轮次');
    const pane = page.locator('#pane-changes');
    const query = pane.getByRole('searchbox');
    const reasoning = first.locator('details.turn-process');
    await reasoning.locator('summary').press('Enter');
    await first.getByText('保留已展开的推理', { exact: true }).waitFor();
    await reasoning.evaluate(el => { window.originalReasoning = el; });
    await live.evaluate(el => { window.originalLiveTurn = el; });
    await first.getByText('验证详情', { exact: true }).press('Enter');
    await first.locator('.change-card').click();
    await query.fill('scope-needle');
    await matches(pane, '1 / 2 条').waitFor();
    await page.locator('#input').fill('未发出的草稿');
    await page.locator('#btn-settings').click();
    const reviewSwitch = page.getByRole('switch', { name: '本轮改动审查', exact: true });
    const evidenceSwitch = page.getByRole('switch', { name: '交付证据', exact: true });
    await reviewSwitch.waitFor();
    assert.equal(await reviewSwitch.isChecked(), false);
    assert.equal(await evidenceSwitch.isChecked(), false);

    /** Use the keyboard and check which durable setting the real route received. */
    async function enable(control, key) {
      const response = page.waitForResponse(response => new URL(response.url()).pathname === '/api/chat/settings');
      await control.press('Space');
      const saved = await response;
      assert.equal(saved.ok(), true);
      assert.deepEqual(saved.request().postDataJSON(), { features: { [key]: true } });
      assert.equal(loadSettings(runtime).get().features[key], true);
    }
    await enable(reviewSwitch, 'turnReview');
    assert.equal(loadSettings(runtime).get().features.deliverySummary, false);
    await enable(evidenceSwitch, 'deliverySummary');
    assert.equal(loadSettings(runtime).get().features.turnReview, true);
    await page.getByRole('button', { name: '关闭设置', exact: true }).click();

    const receipt = first.locator('details.turn-delivery-receipt');
    await receipt.getByText('退出码 7', { exact: true }).waitFor();
    await receipt.evaluate(el => { window.originalReceipt = el; });
    await first.getByRole('button', { name: reviewName, exact: true }).click();
    await matches(pane, '1 / 1 条').waitFor();
    settings.update({ features: { turnReview: false } });
    await pane.getByRole('heading', { name: '本对话的改动' }).waitFor();
    await matches(pane, '1 / 2 条').waitFor();
    assert.equal(await query.inputValue(), 'scope-needle');
    assert.equal(await receipt.evaluate(el => el === window.originalReceipt && el.open), true);
    assert.equal(await reasoning.evaluate(el => el === window.originalReasoning && el.open), true);
    assert.equal(await page.locator('#input').inputValue(), '未发出的草稿');
    await first.getByText('项目变更 · 1 个文件', { exact: true }).waitFor();

    bus.emit({ type: 'delta', conversationId: firstConversation.id, turnId: 'live', blockId: 'live-text', field: 'text', delta: ' + 新片段' });
    await live.getByText('传输前 + 新片段', { exact: true }).waitFor();
    assert.equal(await live.evaluate(el => el === window.originalLiveTurn), true);
    settings.update({ features: { turnReview: true, deliverySummary: false } });
    await first.getByRole('button', { name: reviewName, exact: true }).waitFor();
    await first.locator('.verification-evidence pre').filter({ hasText: '退出码 7' }).waitFor();
    await matches(pane, '1 / 2 条').waitFor();
    assert.equal(await pane.getByRole('button', { name: '查看全部改动' }).count(), 0);
  });
});

/** Exercise the browser against predictable Explorer projections without writing a Git index. */
async function watchGit(page, respond) {
  const requests = [];
  await page.route('**/api/explorer/git', route => {
    requests.push(route.request().postDataJSON());
    return respond(route, requests.length);
  });
  return requests;
}

/** Mirror Explorer's read-only response shape for independent diff layers. */
function gitSnapshot({ staged = '', unstaged = '', untracked = [], truncated = false } = {}) {
  return { repository: true, staged, unstaged, untracked, truncated };
}

/** A same-path Git patch whose contents identify the comparison being displayed. */
function gitPatch(before, after) {
  return `diff --git a/shared.js b/shared.js\n--- a/shared.js\n+++ b/shared.js\n@@ -1 +1 @@\n-${before}\n+${after}\n`;
}

test('Git source shows independent patch layers and shares one read through keyboard tab changes', async () => {
  await withWorkbench({ turnReview: true }, async ({ page, article, firstConversation }) => {
    const release = Promise.withResolvers();
    const requests = await watchGit(page, async (route, n) => {
      if (n === 1) await release.promise;
      return route.fulfill({ json: gitSnapshot({
        staged: gitPatch('head line', 'index line'),
        unstaged: gitPatch('index line', 'worktree line'),
        untracked: ['only-untracked.txt'],
        truncated: true,
      }) });
    });
    try {
      const pane = page.locator('#pane-changes');
      await article(firstRequest).getByRole('button', { name: reviewName, exact: true }).click();
      const sources = pane.getByRole('group', { name: '改动来源', exact: true });
      assert.equal(await sources.count(), 1, 'the review exposes a choice of sources');
      const source = sources.getByRole('button', { name: '查看工作区 Git 差异', exact: true });
      const history = sources.getByRole('button', { name: '对话改动', exact: true });
      const search = pane.getByRole('searchbox', { name: '搜索本轮的差异' });
      await search.fill('scope-needle');
      await matches(pane, '1 / 1 条').waitFor();
      assert.equal(requests.length, 0);
      await source.press('Enter');
      assert.equal(await source.getAttribute('aria-pressed'), 'true');
      assert.equal(await search.isVisible(), false);
      const tabs = pane.getByRole('tablist', { name: 'Git 变更范围' });
      const tab = name => tabs.getByRole('tab', { name, exact: true });
      assert.equal(await tab('未提交').getAttribute('aria-selected'), 'true');
      await tab('未提交').press('ArrowRight');
      assert.equal(await tab('未暂存').evaluate(el => el === document.activeElement), true);
      await page.keyboard.press('End');
      assert.equal(await tab('未跟踪').evaluate(el => el === document.activeElement), true);
      await page.keyboard.press('Home');
      assert.equal(await tab('未提交').evaluate(el => el === document.activeElement), true);
      release.resolve();

      const all = pane.getByRole('tabpanel', { name: '未提交', exact: true });
      const unstagedLayer = all.locator('details').filter({ has: page.getByText('未暂存', { exact: true }) });
      const stagedLayer = all.locator('details').filter({ has: page.getByText('已暂存', { exact: true }) });
      await unstagedLayer.getByText('worktree line', { exact: true }).waitFor();
      await stagedLayer.getByText('head line', { exact: true }).waitFor();
      assert.equal(await unstagedLayer.locator('.del .code').textContent(), 'index line');
      assert.equal(await stagedLayer.locator('.add .code').textContent(), 'index line');
      await all.getByText('only-untracked.txt', { exact: true }).waitFor();
      await all.getByText('差异过长，已截短。', { exact: true }).waitFor();
      assert.equal(await tab('未提交').evaluate(el => el === document.activeElement), true);
      await page.keyboard.press('ArrowRight');
      let active = pane.getByRole('tabpanel', { name: '未暂存', exact: true });
      assert.equal(await active.getByText('worktree line', { exact: true }).isVisible(), true);
      assert.doesNotMatch(await active.innerText(), /head line|only-untracked/);
      await page.keyboard.press('ArrowRight');
      active = pane.getByRole('tabpanel', { name: '已暂存', exact: true });
      assert.equal(await active.getByText('head line', { exact: true }).isVisible(), true);
      assert.doesNotMatch(await active.innerText(), /worktree line|only-untracked/);
      await page.keyboard.press('ArrowRight');
      active = pane.getByRole('tabpanel', { name: '未跟踪', exact: true });
      assert.equal(await active.getByText('only-untracked.txt', { exact: true }).isVisible(), true);
      assert.equal(await active.locator('.patch').count(), 0);
      await page.setViewportSize({ width: 620, height: 820 });
      assert.equal(await tabs.evaluate(el => el.getBoundingClientRect().right <= el.closest('#pane-changes').getBoundingClientRect().right), true);
      await history.press('Enter');
      assert.equal(await history.evaluate(el => el === document.activeElement), true);
      await matches(pane, '1 / 1 条').waitFor();
      assert.equal(await search.inputValue(), 'scope-needle');
      await source.press('Enter');
      await active.getByText('only-untracked.txt', { exact: true }).waitFor();
      assert.deepEqual(requests, [{ project: firstConversation.project }]);
    } finally {
      release.resolve();
    }
  });
});

test('Git distinguishes clean, failed and non-repository results and returns to the legacy entry on disable', async () => {
  await withWorkbench({ turnReview: true }, async ({ page, article, settings }) => {
    const requests = await watchGit(page, (route, n) => {
      if (n === 1) return route.fulfill({ json: gitSnapshot() });
      if (n === 3) return route.continue();
      return route.fulfill({ status: 500, json: { error: '无法读取 Git 仓库' } });
    });
    const pane = page.locator('#pane-changes');
    await article(firstRequest).locator('.change-card').click();
    const sources = pane.getByRole('group', { name: '改动来源', exact: true });
    assert.equal(await sources.count(), 1);
    const source = sources.getByRole('button', { name: '查看工作区 Git 差异' });
    const refresh = pane.getByRole('button', { name: '刷新 Git 差异', exact: true });
    const tabs = pane.getByRole('tablist', { name: 'Git 变更范围' });
    await source.press('Enter');
    await pane.getByText('工作区没有改动。', { exact: true }).waitFor();
    await tabs.getByRole('tab', { name: '已暂存', exact: true }).press('Enter');
    await pane.getByText('没有已暂存的改动。', { exact: true }).waitFor();
    assert.equal(requests.length, 1);
    await refresh.press('Enter');
    await pane.getByText('无法读取 Git 仓库', { exact: true }).waitFor();
    assert.equal(await refresh.evaluate(el => el === document.activeElement), true);
    await tabs.getByRole('tab', { name: '未跟踪', exact: true }).press('Enter');
    assert.equal(await pane.getByText('无法读取 Git 仓库', { exact: true }).isVisible(), true);
    assert.equal(requests.length, 2);
    await refresh.press('Enter');
    await pane.getByText('此目录不是 Git 仓库。', { exact: true }).waitFor();
    assert.equal(requests.length, 3);
    settings.update({ features: { turnReview: false } });
    await sources.waitFor({ state: 'hidden' });
    await pane.getByRole('heading', { name: '本对话的改动', exact: true }).waitFor();
    assert.equal(await tabs.count(), 0);
    const legacy = pane.getByRole('button', { name: '查看工作区 Git 差异', exact: true });
    await legacy.waitFor();
    assert.equal(requests.length, 3);
    await legacy.press('Enter');
    await pane.getByText('无法读取 Git 仓库', { exact: true }).waitFor();
    assert.equal(requests.length, 4);
    settings.update({ features: { turnReview: true } });
    await sources.waitFor();
    assert.equal(await source.getAttribute('aria-pressed'), 'false');
    assert.equal(requests.length, 4);
  });
});

test('Git ignores superseded reads on refresh, on the same project in another conversation, and after a project switch', async () => {
  await withWorkbench({ turnReview: true }, async ({ page, article, firstConversation, otherConversation, otherProject }) => {
    const held = [1, 2, 4].map(n => [n, { start: Promise.withResolvers(), release: Promise.withResolvers() }]);
    const gates = new Map(held);
    const requests = await watchGit(page, async (route, n) => {
      const gate = gates.get(n);
      if (gate) {
        gate.start.resolve();
        await gate.release.promise;
      }
      return route.fulfill({ json: gitSnapshot({ untracked: [`read-${n}.txt`] }) });
    });
    const pane = page.locator('#pane-changes');
    const gitButton = pane.getByRole('group', { name: '改动来源', exact: true })
      .getByRole('button', { name: '查看工作区 Git 差异', exact: true });
    const refresh = pane.getByRole('button', { name: '刷新 Git 差异', exact: true });
    /** Wait for the old browser fetches and their DOM updates before checking current results. */
    async function release(...numbers) {
      await Promise.all(numbers.map(async n => {
        const arrived = page.waitForResponse(async r => r.url().endsWith('/api/explorer/git') &&
          (await r.json()).untracked.includes(`read-${n}.txt`));
        gates.get(n).release.resolve();
        const response = await arrived;
        await response.finished();
      }));
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    }
    try {
      await article(firstRequest).getByRole('button', { name: reviewName, exact: true }).click();
      assert.equal(await gitButton.count(), 1);
      await gitButton.press('Enter');
      await gates.get(1).start.promise;
      await page.getByText(otherConversation.title, { exact: true }).first().click();
      await pane.getByText('other.js', { exact: true }).waitFor();
      await gitButton.press('Enter');
      await gates.get(2).start.promise;
      await refresh.press('Enter');
      await pane.getByText('read-3.txt', { exact: true }).waitFor();
      await release(2, 1);
      assert.equal(await pane.getByText('read-3.txt', { exact: true }).isVisible(), true);
      assert.doesNotMatch(await pane.innerText(), /read-[12]\.txt/);

      await page.evaluate(project => window.H.actions.newChat(project), firstConversation.project);
      await pane.getByRole('heading', { name: '本对话的改动', exact: true }).waitFor();
      await gitButton.press('Enter');
      await gates.get(4).start.promise;
      await page.evaluate(project => window.H.actions.newChat(project), otherProject);
      await pane.getByRole('heading', { name: '本对话的改动', exact: true }).waitFor();
      await gitButton.press('Enter');
      await pane.getByText('read-5.txt', { exact: true }).waitFor();
      await release(4);
      assert.equal(await pane.getByText('read-5.txt', { exact: true }).isVisible(), true);
      assert.doesNotMatch(await pane.innerText(), /read-4\.txt/);
      assert.deepEqual(requests.map(r => r.project), [firstConversation.project, otherConversation.project,
        otherConversation.project, firstConversation.project, otherProject]);
    } finally {
      for (const gate of gates.values()) gate.release.resolve();
    }
  });
});

/** Seed real checkpoint snapshots and expose their guarded HTTP route to Chromium. */
async function withFileRestore(run, { running = false } = {}) {
  const root = mkdtempSync(join(tmpRoot, 'turn-file-review-'));
  const runtime = join(root, 'runtime');
  const bus = createEventBus();
  const settings = loadSettings(runtime, bus);
  settings.update({ features: { turnReview: true } });
  const store = openChatStore(runtime);
  const models = { list: () => [], get: () => null, pick() { throw new Error('No model in the file review fixture'); } };
  const engine = createChatEngine({ runtime, store, bus, models, settings: settings.get });
  const checkpoints = createCheckpoints(runtime);
  /** Persist the tool's original and final file snapshots without sending a model turn. */
  function record(id, title, status) {
    const project = join(root, id);
    mkdirSync(project);
    const conversation = engine.createConversation({ project, title });
    const turnId = `turn-${id}`;
    const checkpoint = checkpoints.forTurn(conversation.id, turnId);
    const before = Array.from({ length: 64 }, (_, i) => `before-line-${i}\n`).join('');
    const after = Array.from({ length: 64 }, (_, i) => `after-line-${i}\n`).join('');
    const path = join(project, 'selected [file].txt');
    const sibling = join(project, 'sibling.txt');
    const blocks = [path, sibling].map(file => {
      checkpoint.recordOriginal(file, Buffer.from(before));
      writeFileSync(file, after);
      const edit = checkpoint.finalize(file);
      assert.ok(edit);
      return { kind: 'change', id: `change:${edit.path}`, change: edit };
    });
    const missing = change(join(project, 'missing-snapshot.txt'), 'unrecorded');
    blocks.push({ ...missing, id: `change:${missing.change.path}` });
    const turn = {
      id: turnId, conversationId: conversation.id, userText: title + '的变更', status,
      startedAt: '2026-12-10T12:00:00.000Z', endedAt: status === 'running' ? null : '2026-12-10T12:00:02.000Z',
      access: 'edit', attachments: [], modelId: null, blocks, usage: null, undone: false,
    };
    store.saveTurn(turn);
    return { conversation, turn, block: blocks[0], path, sibling, missingPath: missing.change.path, before, after };
  }
  try {
    const primary = record('primary', '文件审查项目', running ? 'running' : 'done');
    const other = record('secondary', '另一个文件审查项目', 'done');
    await withReviewPage({ engine, bus, settings, models, skills: { list: () => [] } }, page =>
      run({ page, bus, settings, store, checkpoints, primary, other }));
  } finally {
    await engine.close();
    store.db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** Pick a recorded file row by its turn and visible filename. */
function fileReviewRow(page, fixture, name = 'selected [file].txt') {
  return page.locator(`#pane-changes .chg-turn[data-turn-id="${fixture.turn.id}"] details`)
    .filter({ has: page.getByText(name, { exact: true }) });
}

/** Watch the correctly scoped mutation or detail request. */
function fileReviewResponse(page, fixture, action = 'restore-file') {
  const suffix = action ? '/' + action : '';
  return page.waitForResponse(response => new URL(response.url()).pathname ===
    `/api/chat/conversations/${fixture.conversation.id}${suffix}`);
}

/** Count conversation mutations separately from the read-only POST that loads the preview. */
function watchReviewWrites(page) {
  const writes = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (!/^\/api\/chat\/conversations(?:\/|$)/.test(path) || ['GET', 'HEAD'].includes(request.method())) return;
    if (request.method() === 'POST' && /^\/api\/chat\/conversations\/[^/]+\/rewind\/preview$/.test(path)) return;
    writes.push({ method: request.method(), path, body: request.postDataJSON() });
  });
  return writes;
}

/** Open the selected turn's preview from its review button and pair the dialog with its host response. */
async function openBatchPreview(page, fixture) {
  const section = page.locator(`#pane-changes .chg-turn[data-turn-id="${fixture.turn.id}"]`);
  const [response] = await Promise.all([
    fileReviewResponse(page, fixture, 'rewind/preview'),
    section.getByRole('button', { name: '撤销本轮', exact: true }).click(),
  ]);
  assert.equal(response.status(), 200);
  assert.deepEqual(response.request().postDataJSON(), { turnId: fixture.turn.id });
  const dialog = page.getByRole('dialog', { name: '撤销本轮改动', exact: true });
  await dialog.waitFor();
  const preview = await response.json();
  const files = dialog.locator('.rewind-files details');
  assert.equal(await files.count(), preview.files.length);
  if (preview.files.length) {
    const row = files.first();
    assert.equal(await row.locator('summary').getAttribute('title'), preview.files[0].path);
    await row.locator('summary').click();
    await row.locator('.rewind-path').waitFor();
    await row.locator('summary').click();
  }
  return { dialog, preview };
}

/** Open the first turn's review directly from its rendered card, even while running. */
async function openFileReview(page, fixture) {
  await page.getByText(fixture.conversation.title, { exact: true }).first().click();
  const turn = page.locator('article.turn').filter({ has: page.getByText(fixture.turn.userText, { exact: true }) });
  await turn.locator('.change-card').first().click();
  return turn;
}

test('file review restores and reapplies real checkpoint bytes and explains a host conflict in the exact row', async () => {
  await withFileRestore(async ({ page, primary, bus, store }) => {
    const turn = await openFileReview(page, primary);
    const pane = page.locator('#pane-changes');
    const row = fileReviewRow(page, primary);
    const restore = row.getByRole('button', { name: '还原此文件', exact: true });
    const reapply = row.getByRole('button', { name: '重做', exact: true });
    assert.equal(await restore.count(), 1, 'an eligible checkpoint has a file-level action');
    assert.equal(await fileReviewRow(page, primary, 'missing-snapshot.txt').getByRole('button', { name: '还原此文件' }).count(), 0);
    const query = pane.getByRole('searchbox');
    await query.fill('after-line-44');
    await matches(pane, '1 / 2 条').waitFor();
    const patch = row.locator('.patch');
    await patch.evaluate(el => { el.scrollTop = 70; window.originalFilePatch = el; window.originalFilePatchTop = el.scrollTop; });
    await page.locator('#input').fill('还原前已有的草稿');
    let requests = 0;
    page.on('request', request => { if (request.url().endsWith('/restore-file')) requests++; });
    await restore.press('Enter');
    let dialog = page.getByRole('dialog', { name: '还原此文件', exact: true });
    assert.match(await dialog.innerText(), /第 1 轮/);
    assert.ok((await dialog.innerText()).includes(primary.block.change.path));
    assert.equal(await dialog.getByRole('button', { name: '取消' }).evaluate(el => el === document.activeElement), true);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(requests, 0);
    assert.equal(await restore.evaluate(el => el === document.activeElement), true);

    // Escape hides the native dialog before its close event releases the per-conversation lock.
    await restore.and(page.locator('[aria-disabled="false"]')).waitFor();
    assert.equal(requests, 0);
    assert.equal(readFileSync(primary.path, 'utf8'), primary.after);
    await restore.press('Enter');
    await dialog.waitFor();
    const refreshed = fileReviewResponse(page, primary, '');
    const restored = fileReviewResponse(page, primary);
    await dialog.getByRole('button', { name: '还原此文件', exact: true }).click();
    const response = await restored;
    assert.equal(response.status(), 200);
    assert.deepEqual(response.request().postDataJSON(), { turnId: primary.turn.id, blockId: primary.block.id, direction: 'restore' });
    const result = await response.json();
    assert.deepEqual([result.changed, result.canReapply, result.block.fileRestore, result.block.fileRestoreEligible], [true, true, 'restored', true]);
    assert.equal(readFileSync(primary.path, 'utf8'), primary.before);
    assert.equal(readFileSync(primary.sibling, 'utf8'), primary.after);
    await refreshed;
    await reapply.waitFor();
    assert.equal(await reapply.evaluate(el => el === document.activeElement), true);
    assert.equal(await patch.evaluate(el => el === window.originalFilePatch && el.scrollTop === window.originalFilePatchTop), true);
    assert.equal(await query.inputValue(), 'after-line-44');
    assert.equal(await page.locator('#input').inputValue(), '还原前已有的草稿');
    assert.equal(await pane.getByRole('button', { name: '撤销本轮' }).isEnabled(), true);

    bus.emit({ type: 'block', conversationId: primary.conversation.id, turnId: primary.turn.id, block: primary.block });
    await page.waitForFunction(seq => window.H.state.lastSeq >= seq, bus.lastSeq);
    assert.equal(await reapply.isVisible(), true, 'a delayed change block cannot erase the confirmed restore');
    await turn.locator('.change-card').first().getByText('已还原', { exact: true }).waitFor();
    bus.emit({ type: 'turn', turn: primary.turn });
    await page.waitForFunction(seq => window.H.state.lastSeq >= seq, bus.lastSeq);
    assert.equal(await reapply.isVisible(), true, 'a delayed full turn cannot erase the confirmed restore');
    await turn.locator('.change-card').first().getByText('已还原', { exact: true }).waitFor();
    await reapply.press('Enter');
    dialog = page.getByRole('dialog', { name: '重做此文件', exact: true });
    assert.ok((await dialog.innerText()).includes(primary.block.change.path));
    const reapplied = fileReviewResponse(page, primary);
    await dialog.getByRole('button', { name: '重做', exact: true }).click();
    const redo = await reapplied;
    assert.equal(redo.status(), 200);
    assert.deepEqual(redo.request().postDataJSON(), { turnId: primary.turn.id, blockId: primary.block.id, direction: 'reapply' });
    await restore.waitFor();
    assert.equal(readFileSync(primary.path, 'utf8'), primary.after);

    writeFileSync(primary.path, '工作区有更新的独立修改');
    await restore.press('Enter');
    dialog = page.getByRole('dialog', { name: '还原此文件', exact: true });
    const refused = fileReviewResponse(page, primary);
    await dialog.getByRole('button', { name: '还原此文件', exact: true }).click();
    assert.equal((await refused).ok(), false);
    await row.getByText('文件内容与检查点冲突，请先核对工作区', { exact: true }).waitFor();
    assert.equal(await reapply.count(), 0);
    assert.equal(readFileSync(primary.path, 'utf8'), '工作区有更新的独立修改');
    assert.equal(await page.locator('#input').inputValue(), '还原前已有的草稿');
    assert.equal(requests, 3);

    // A later edit to either target must stop the whole selection at the preview.
    writeFileSync(primary.path, primary.after);
    const humanEdit = '撤销前修改了另一文件', unrecorded = '没有原件的独立文件';
    writeFileSync(primary.sibling, humanEdit);
    writeFileSync(primary.missingPath, unrecorded);
    const beforeBatch = store.listTurns(primary.conversation.id, true);
    const branchKey = `chat:branch:${primary.conversation.id}`;
    const branchBefore = store.getState(branchKey);
    const writes = watchReviewWrites(page);
    const blocked = await openBatchPreview(page, primary);
    assert.deepEqual(blocked.preview.conflicts, [primary.sibling]);
    const conflictsGroup = blocked.dialog.locator('details').filter({ has: page.getByText('以下冲突会阻止整次文件还原', { exact: true }) });
    assert.deepEqual(await conflictsGroup.getByRole('listitem').allTextContents(), [primary.sibling]);
    assert.equal(await blocked.dialog.getByRole('button', { name: '撤销', exact: true }).count(), 0);
    await blocked.dialog.getByRole('button', { name: '知道了', exact: true }).click();
    await blocked.dialog.waitFor({ state: 'hidden' });
    assert.deepEqual(writes, []);
    assert.deepEqual(store.listTurns(primary.conversation.id, true), beforeBatch);
    assert.deepEqual(store.getState(branchKey), branchBefore);
    assert.equal(readFileSync(primary.path, 'utf8'), primary.after);
    assert.equal(readFileSync(primary.sibling, 'utf8'), humanEdit);
    assert.equal(await pane.getByRole('button', { name: '撤销本轮' }).isEnabled(), true);
    assert.equal(await page.locator('#input').inputValue(), '还原前已有的草稿');

    writeFileSync(primary.sibling, primary.after);
    const ready = await openBatchPreview(page, primary);
    assert.deepEqual(ready.preview.conflicts, []);
    assert.deepEqual(ready.preview.files.map(file => file.path), [primary.path, primary.sibling]);
    const omission = { turnId: primary.turn.id, path: primary.missingPath, reason: '历史变更缺少文件快照', blocking: false };
    assert.deepEqual(ready.preview.omissions, [omission]);
    await ready.dialog.getByText(`${omission.path} · ${omission.reason}`, { exact: true }).waitFor();
    assert.deepEqual(writes, []);
    const [undoResponse] = await Promise.all([
      fileReviewResponse(page, primary, 'undo'),
      ready.dialog.getByRole('button', { name: '撤销', exact: true }).click(),
    ]);
    assert.equal(undoResponse.status(), 200);
    assert.match(ready.preview.revision, /^[a-f0-9]{64}$/);
    assert.deepEqual(writes, [{ method: 'POST', path: `/api/chat/conversations/${primary.conversation.id}/undo`,
      body: { turnId: primary.turn.id, revision: ready.preview.revision } }]);
    assert.deepEqual(await undoResponse.json(), { restored: [primary.path, primary.sibling], conflicts: [] });
    await pane.locator('.undo-result').getByText('已还原 2 个文件。', { exact: true }).waitFor();
    assert.equal(readFileSync(primary.path, 'utf8'), primary.before);
    assert.equal(readFileSync(primary.sibling, 'utf8'), primary.before);
    assert.equal(readFileSync(primary.missingPath, 'utf8'), unrecorded);
    const committed = store.getTurn(primary.turn.id);
    assert.deepEqual(store.getState(branchKey), branchBefore);
    assert.equal(committed.undone, true);
    assert.ok(committed.withdrawnAt);
    assert.deepEqual(committed.blocks.filter(block => block.change?.reverted).map(block => block.change.path), [primary.path, primary.sibling]);
    assert.equal(await pane.getByRole('button', { name: '已撤销', exact: true }).isDisabled(), true);
    assert.equal(await restore.count(), 0, 'a file withdrawn by whole-turn undo no longer has a file-level action');
    assert.equal(await reapply.count(), 0);
    await turn.locator('.change-card').first().getByText('已还原', { exact: true }).waitFor();
  });
});

test('file review blocks the batch when an uncaptured change overlaps a later captured path', async () => {
  await withFileRestore(async ({ page, primary, store, checkpoints }) => {
    const laterId = 'later-capture';
    const checkpoint = checkpoints.forTurn(primary.conversation.id, laterId);
    writeFileSync(primary.missingPath, 'unrecorded');
    checkpoint.record(primary.missingPath);
    writeFileSync(primary.missingPath, 'later recorded bytes');
    const change = checkpoint.finalize(primary.missingPath);
    assert.ok(change);
    store.saveTurn({ ...primary.turn, id: laterId, parentTurnId: primary.turn.id, userText: '后来记录的同一路径',
      startedAt: '2026-12-10T12:01:00.000Z', endedAt: '2026-12-10T12:01:02.000Z',
      blocks: [{ kind: 'change', id: `change:${change.path}`, change }] });
    const before = store.listTurns(primary.conversation.id, true);
    await openFileReview(page, primary);
    const writes = watchReviewWrites(page);
    const { dialog, preview } = await openBatchPreview(page, primary);
    assert.deepEqual(preview.conflicts, []);
    assert.ok(preview.files.some(file => file.turnId === laterId && file.path === primary.missingPath));
    const omission = { turnId: primary.turn.id, path: primary.missingPath, reason: '历史变更缺少文件快照', blocking: true };
    assert.deepEqual(preview.omissions, [omission]);
    await dialog.getByText(`${omission.path} · ${omission.reason}`, { exact: true }).waitFor();
    assert.equal(await dialog.getByRole('button', { name: '撤销', exact: true }).count(), 0);
    await dialog.getByRole('button', { name: '知道了', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual(writes, []);
    assert.deepEqual(store.listTurns(primary.conversation.id, true), before);
    assert.equal(readFileSync(primary.path, 'utf8'), primary.after);
    assert.equal(readFileSync(primary.sibling, 'utf8'), primary.after);
    assert.equal(readFileSync(primary.missingPath, 'utf8'), 'later recorded bytes');
  });
});

test('file review refreshes a finished turn, scopes row errors, and ignores delayed results during navigation', async () => {
  await withFileRestore(async ({ page, primary, other, bus, store, settings }) => {
    await openFileReview(page, primary);
    const row = fileReviewRow(page, primary);
    const restore = row.getByRole('button', { name: '还原此文件', exact: true });
    assert.equal(await restore.count(), 0);
    const detail = fileReviewResponse(page, primary, '');
    const finished = { ...primary.turn, status: 'done', endedAt: '2026-12-10T12:00:02.000Z' };
    store.saveTurn(finished);
    bus.emit({ type: 'turn', turn: finished });
    const [details] = await Promise.all([detail, restore.waitFor({ timeout: 3000 })]);
    assert.equal(details.ok(), true);
    const release = Promise.withResolvers();
    const started = Promise.withResolvers();
    let posts = 0;
    await page.route('**/restore-file', async route => {
      posts++;
      if (posts === 1) return route.fulfill({ status: 409, json: { error: '该快照已在另一处更新' } });
      try {
        const real = await route.fetch();
        started.resolve();
        await release.promise;
        await route.fulfill({ response: real });
      } catch (error) {
        started.reject(error);
        throw error;
      }
    });
    const confirm = () => page.getByRole('dialog', { name: '还原此文件', exact: true })
      .getByRole('button', { name: '还原此文件', exact: true }).click();
    try {
      await restore.press('Enter');
      await confirm();
      const error = row.getByText('该快照已在另一处更新', { exact: true });
      await error.waitFor();
      assert.equal(await fileReviewRow(page, primary, 'sibling.txt').getByText('该快照已在另一处更新', { exact: true }).count(), 0);
      assert.equal(readFileSync(primary.path, 'utf8'), primary.after);
      await restore.press('Enter');
      await confirm();
      await started.promise;
      await restore.evaluate(el => { el.click(); el.click(); });
      assert.equal(await page.getByRole('dialog').count(), 0);
      assert.equal(posts, 2);
      await openFileReview(page, other);
      const otherRow = fileReviewRow(page, other);
      await otherRow.getByRole('button', { name: '还原此文件', exact: true }).waitFor();
      await page.locator('#input').fill('新项目的草稿');
      const arriving = fileReviewResponse(page, primary);
      release.resolve();
      await (await arriving).finished();
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await otherRow.getByRole('button', { name: '重做', exact: true }).count(), 0);
      assert.equal(await page.locator('#input').inputValue(), '新项目的草稿');
      assert.equal(readFileSync(other.path, 'utf8'), other.after);
      assert.equal(readFileSync(primary.path, 'utf8'), primary.before);
      settings.update({ features: { turnReview: false } });
      await otherRow.getByRole('button', { name: '还原此文件', exact: true }).waitFor({ state: 'hidden' });
      assert.equal(await page.locator('#pane-changes').getByRole('button', { name: '撤销本轮' }).isEnabled(), true);
    } finally {
      release.resolve();
    }
  }, { running: true });
});

test('file review fetches eligibility when enabled after a turn finished with the feature off', async () => {
  await withFileRestore(async ({ page, primary, bus, store, settings }) => {
    await openFileReview(page, primary);
    settings.update({ features: { turnReview: false } });
    const pane = page.locator('#pane-changes');
    await pane.getByRole('group', { name: '改动来源' }).waitFor({ state: 'hidden' });
    const detailPath = `/api/chat/conversations/${primary.conversation.id}`;
    let reads = 0;
    page.on('request', request => { if (new URL(request.url()).pathname === detailPath) reads++; });
    const finished = { ...primary.turn, status: 'done', endedAt: '2026-12-10T12:00:02.000Z' };
    store.saveTurn(finished);
    bus.emit({ type: 'turn', turn: finished });
    await page.waitForFunction(seq => window.H.state.lastSeq >= seq, bus.lastSeq);
    await pane.getByRole('button', { name: '撤销本轮' }).click({ trial: true });
    const restore = fileReviewRow(page, primary).getByRole('button', { name: '还原此文件', exact: true });
    assert.equal(await restore.count(), 0);
    assert.equal(reads, 0, 'the disabled feature does not make a detail request');

    settings.update({ features: { turnReview: true } });
    await restore.waitFor({ timeout: 3000 });
    assert.equal(reads, 1);
  }, { running: true });
});

test('file review reads eligibility on first open when the initial history lacks it', async () => {
  await withFileRestore(async ({ page, primary }) => {
    const detailPath = `/api/chat/conversations/${primary.conversation.id}`;
    let reads = 0;
    await page.route(url => url.pathname === detailPath, async route => {
      if (++reads !== 1) return route.continue();
      const response = await route.fetch();
      const detail = await response.json();
      const turn = detail.turns.find(turn => turn.id === primary.turn.id);
      assert.equal(turn.endedAt, primary.turn.endedAt);
      assert.equal(turn.blocks[0].fileRestoreEligible, true);
      for (const block of turn.blocks) delete block.fileRestoreEligible;
      await route.fulfill({ response, json: detail });
    });
    await page.getByText(primary.conversation.title, { exact: true }).first().click();
    const turn = page.locator('article.turn').filter({ has: page.getByText(primary.turn.userText, { exact: true }) });
    await turn.getByRole('button', { name: reviewName, exact: true }).click();
    await fileReviewRow(page, primary).getByRole('button', { name: '还原此文件', exact: true }).waitFor({ timeout: 2000 });
    assert.equal(reads, 2, 'opening review requests one host projection');
    assert.equal(await fileReviewRow(page, primary, 'missing-snapshot.txt').getByRole('button', { name: '还原此文件' }).count(), 0);
  });
});

test('file review retries a pre-completion detail and restores after visiting Files', async () => {
  await withFileRestore(async ({ page, primary, bus, store }) => {
    const turn = await openFileReview(page, primary);
    const review = turn.getByRole('button', { name: reviewName, exact: true });
    const row = fileReviewRow(page, primary);
    const restore = row.getByRole('button', { name: '还原此文件', exact: true });
    assert.equal(await restore.count(), 0);
    const detailPath = `/api/chat/conversations/${primary.conversation.id}`;
    let reads = 0;
    await page.route(url => url.pathname === detailPath, async route => {
      if (++reads !== 1) return route.continue();
      const response = await route.fetch();
      const detail = await response.json();
      const recorded = detail.turns.find(turn => turn.id === primary.turn.id);
      recorded.status = 'running';
      recorded.endedAt = null;
      for (const block of recorded.blocks) delete block.fileRestoreEligible;
      await route.fulfill({ response, json: detail });
    });
    const initialDetail = fileReviewResponse(page, primary, '');
    const finished = { ...primary.turn, status: 'done', endedAt: '2026-12-10T12:00:02.000Z' };
    store.saveTurn(finished);
    bus.emit({ type: 'turn', turn: finished });
    await review.waitFor();
    assert.equal((await (await initialDetail).json()).turns.find(turn => turn.id === finished.id).endedAt, null);
    await restore.waitFor({ timeout: 2000 });
    assert.equal(reads, 2, 'the finished event recovers from the stale response before any explicit review click');

    await review.click();
    await page.getByRole('tab', { name: '文件', exact: true }).click();
    await page.getByRole('tree', { name: '项目文件' }).getByRole('button', { name: 'selected [file].txt', exact: true }).click();
    const preview = page.locator('#file-preview .file-text');
    await preview.waitFor();
    assert.equal(await preview.textContent(), primary.after);
    bus.emit({ type: 'turn', turn: finished });
    await page.waitForFunction(seq => window.H.state.lastSeq >= seq, bus.lastSeq);
    await review.click();
    if (await row.getAttribute('open') === null) await row.locator('summary').click();
    await restore.click();
    assert.equal(reads, 2, 'the same finished boundary is reused after pane navigation and replay');
    const result = fileReviewResponse(page, primary);
    await page.getByRole('dialog', { name: '还原此文件', exact: true }).getByRole('button', { name: '还原此文件', exact: true }).click();
    assert.equal((await result).status(), 200);
    await row.getByText('已还原此文件。', { exact: true }).waitFor();
    assert.equal(readFileSync(primary.path, 'utf8'), primary.before);
  }, { running: true });
});

test('review visuals shorten project paths and keep the original paths searchable', async () => {
  await withFileRestore(async ({ page, primary, store, settings }) => {
    const project = primary.conversation.project.replaceAll('\\', '/');
    const inside = `${project}/src/起点.txt`;
    const neighbor = `${project}-other/src/邻居.txt`;
    const ambiguous = `${project}/../外部.txt`;
    const paths = [[inside, 'src/起点.txt'], [neighbor, neighbor], [ambiguous, ambiguous]];
    const windowsPath = /^[a-z]:\//i.test(project) ? `${project}/lib/混合.txt`.replaceAll('/', '\\') : null;
    if (windowsPath) paths.push([windowsPath, 'lib/混合.txt']);
    store.saveTurn({ ...primary.turn, blocks: paths.map(([path], i) => ({
      ...change(path, `new value ${i}`), id: `visual-change-${i}`,
    })) });

    await page.setViewportSize({ width: 1266, height: 784 });
    await page.getByText(primary.conversation.title, { exact: true }).first().click();
    const turn = page.locator('article.turn').filter({ has: page.getByText(primary.turn.userText, { exact: true }) });
    await turn.getByRole('button', { name: reviewName, exact: true }).click();
    const pane = page.locator('#pane-changes');
    const labels = pane.locator('.chg-turn summary > .path');
    assert.deepEqual(await labels.evaluateAll(nodes => nodes.map(node => [node.title, node.textContent])), paths);
    const label = labels.first();
    const [dir, base] = await label.locator('span').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().top));
    assert.equal(dir, base, 'the project-relative title fits on one line at the desktop repro width');
    const search = pane.getByRole('searchbox');
    for (const [path, display] of paths) {
      for (const query of new Set([path, display])) {
        await search.fill(query);
        await matches(pane, '1 / 1 条').waitFor();
        assert.equal(await pane.locator('summary.diff-search-active > .path').getAttribute('title'), path);
      }
    }
    assert.equal(await turn.locator('.change-card .path').first().textContent(), inside);
    assert.equal(await pane.locator('.chg-file .add .code').first().textContent(), 'new value 0');
    settings.update({ features: { turnReview: false } });
    await pane.getByRole('heading', { name: '本对话的改动', exact: true }).waitFor();
    assert.equal(await labels.first().textContent(), inside);
  });
});

/** Measure rendered text against the composited button surface and inspect its state markers. */
function selectionAppearance(button) {
  return button.evaluate(async el => {
    // Let the existing theme surface transition settle before sampling the actual colors.
    const transitions = el.getAnimations().filter(animation => animation instanceof CSSTransition);
    await Promise.allSettled(transitions.map(animation => animation.finished));
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const paint = color => { ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); };
    const luminance = () => {
      const rgb = [...ctx.getImageData(0, 0, 1, 1).data.slice(0, 3)].map(channel => {
        const value = channel / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      });
      return rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
    };
    const surfaces = [];
    for (let current = el; current; current = current.parentElement) surfaces.unshift(getComputedStyle(current).backgroundColor);
    paint('white');
    surfaces.forEach(paint);
    const background = luminance();
    const style = getComputedStyle(el);
    paint(style.color);
    const text = luminance();
    const marker = getComputedStyle(el, '::after');
    return {
      contrast: (Math.max(text, background) + 0.05) / (Math.min(text, background) + 0.05),
      underline: marker.content !== 'none' && parseFloat(marker.borderBlockEndWidth) > 0,
      focus: el === document.activeElement && el.matches(':focus-visible') && style.outlineStyle !== 'none',
    };
  });
}

test('review visuals keep source and Git selections legible with keyboard focus', async t => {
  await withWorkbench({ turnReview: true }, async ({ page, article, settings }) => {
    await page.setViewportSize({ width: 1266, height: 784 });
    await article(firstRequest).getByRole('button', { name: reviewName, exact: true }).click();
    const pane = page.locator('#pane-changes');
    const sources = pane.getByRole('group', { name: '改动来源' });
    const history = sources.getByRole('button', { name: '对话改动' });
    const git = sources.getByRole('button', { name: '查看工作区 Git 差异' });
    // Start from the keyboard to verify both the selected marker and the focus ring.
    for (const theme of ['light', 'dark']) {
      settings.update({ theme });
      await page.waitForFunction(value => document.documentElement.dataset.theme === value, theme);
      for (const [button, caption] of [[history, '对话改动'], [git, '工作区 Git']]) {
        await button.press('Enter');
        assert.equal(await button.getAttribute('aria-pressed'), 'true');
        const view = await selectionAppearance(button);
        t.diagnostic(`${theme} ${caption} contrast ${view.contrast.toFixed(2)}:1`);
        assert.ok(view.contrast >= 4.5, `${theme} ${caption} contrast must be at least 4.5:1`);
        assert.equal(view.underline, true);
        assert.equal(view.focus, true);
      }
      await pane.getByRole('tab', { selected: true }).press('Home');
      await pane.getByRole('tab', { name: '未提交', exact: true }).press('ArrowRight');
      const selected = pane.getByRole('tab', { name: '未暂存', exact: true });
      assert.equal(await selected.getAttribute('aria-selected'), 'true');
      const tabView = await selectionAppearance(selected);
      t.diagnostic(`${theme} 未暂存 contrast ${tabView.contrast.toFixed(2)}:1`);
      assert.ok(tabView.contrast >= 4.5);
      assert.equal(tabView.underline, true);
      assert.equal(tabView.focus, true);
    }
  });
});
