/* Exercise the run pane, expert cards and narrow queue in Chromium over local Workbench HTTP and SSE. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createEventBus, loadSettings } from '../../src/chat/store.ts';
import { localChromium } from '../../src/workbench/preview-chromium.ts';
import { startWorkbench } from '../../src/workbench/server.ts';
import { tmpRoot } from '../helpers/platform.ts';
import { requirePlaywrightRoot } from './playwright-root.mjs';

const first = 'monitor-first', other = 'monitor-other';
const firstTitle = '运行面板会话', otherTitle = '另一个运行面板会话';
const liveId = 'turn ["live"]', oldId = 'turn ["previous"]';
const expertId = 'expert ["same"]', changeId = 'change ["same"]';
const path = 'src/a-very-long-directory-with-a-shared-filename/same-name.js';
const at = '2026-12-10T12:00:00.000Z';
const goal = '核对当前轮次的改动';
const otherGoal = '另一会话的历史目标';
const flagNames = {
  taskMonitor: '任务监视器',
  expertCards: '专家卡片',
  conversationStatus: '会话状态',
  queueBar: '队列条',
  turnReview: '本轮改动审查',
  deliverySummary: '交付证据',
};

/** Reuse both the filename and the block ID while keeping each diff distinguishable. */
function change(after) {
  return { kind: 'change', id: changeId, change: {
    path, line: 1, before: 'original', after, patch: `@@ -1 +1 @@\n-original\n+${after}`,
  } };
}

/** A recorded background tool call carries the tool's status, separate from any job lifetime. */
function background(result = '宿主记录的启动回执') {
  return { kind: 'tool', id: 'background ["start"]', name: 'background_shell', args: { action: 'start', command: 'local-fixture' },
    status: 'done', result, startedAt: at, endedAt: at };
}

/** Provide every expert fact independently so the asserted source and provider can differ. */
function expert(patch = {}) {
  return { kind: 'subagent', id: expertId, agentId: 'expert-run', agentType: 'reviewer', description: '核对证据',
    modelId: 'fixture/selected', modelSource: 'settings', status: 'running', summary: '',
    delegation: { reason: '主会话需要独立复核', parallel: 1, writer: false },
    childTurns: [{ kind: 'text', id: 'child-report', text: '第一条过程记录' }], ...patch };
}

/** Use the real server and event bus, with a local fixture for the chat engine's recorded data. */
async function withWorkbench(features, run, { separateProject = false } = {}) {
  const root = mkdtempSync(join(tmpRoot, 'task-monitor-'));
  const runtime = join(root, 'runtime'), project = join(root, 'project');
  const otherProject = separateProject ? join(root, 'other-project') : project;
  mkdirSync(join(runtime, 'chat'), { recursive: true });
  mkdirSync(project, { recursive: true });
  mkdirSync(otherProject, { recursive: true });
  const conversations = [
    { id: first, title: firstTitle, project, mode: 'build', origin: 'user', updatedAt: at },
    { id: other, title: otherTitle, project: otherProject, mode: 'build', origin: 'user', updatedAt: at },
  ];
  const turn = { id: liveId, conversationId: first, status: 'running', userText: goal, startedAt: at, attachments: [], blocks: [
    { kind: 'todo', id: 'live-todos', items: [{ text: '核对文件', status: 'in_progress' }, { text: '收集回执', status: 'pending' }] },
    { kind: 'approval', id: 'approval ["pending"]', approvalId: 'actual-approval-id', toolName: 'write', summary: '允许改动指定文件？', decision: 'pending' },
    { kind: 'question', id: 'question ["pending"]', questionId: 'actual-question-id', question: '选择哪条验收路径？' },
    { kind: 'question', id: 'cancelled', questionId: 'cancelled-id', question: '已取消的问题', answer: null, cancelled: true },
    background(), change('current-turn-result'), expert(),
    expert({ id: 'supervisor:fixture', agentType: 'supervisor', description: '现有 Supervisor 卡片', childTurns: [] }),
  ] };
  const older = { ...turn, id: oldId, userText: '前一轮目标', status: 'done', endedAt: at, blocks: [
    { kind: 'todo', id: 'old-todos', items: [{ text: '历史待办已完成', status: 'completed' }] }, change('old-turn-result'),
    expert({ description: '以前的复核', status: 'completed', summary: '以前的报告', childTurns: [] }),
  ] };
  const otherTurn = { ...turn, conversationId: other, userText: otherGoal, status: 'done', endedAt: at, blocks: [
    change('different-conversation-result'),
    expert({ description: '另一会话的复核', status: 'completed', summary: '另一会话的报告', childTurns: [] }),
  ], verification: { state: 'failed', checks: [{ toolId: 'check-id', command: 'node --test local.test.js', exitCode: 7 }] } };
  const bus = createEventBus();
  const settings = loadSettings(runtime, bus);
  if (features) settings.update({ features });
  const chat = {
    engine: {
      listConversations: () => conversations,
      getConversation: id => ({ conversation: conversations.find(c => c.id === id), turns: id === first ? [older, turn] : [otherTurn] }),
      steerQueue: id => id === first ? [{
        id: 'recorded-queue-id', conversationId: first, turnId: liveId, text: '保留的排队草稿',
        status: 'queued', mode: 'followUp', while: 'tool_gap', attachments: [], submittedAt: at,
      }] : [],
    },
    settings, bus, models: { list: () => [] }, skills: { list: () => [] },
  };
  let board, browser;
  try {
    board = await startWorkbench({}, { port: 0, chat });
    const tools = requirePlaywrightRoot();
    const { chromium } = await import(pathToFileURL(join(tools, 'playwright/node_modules/playwright/index.mjs')));
    const executablePath = localChromium();
    assert.ok(executablePath, 'Local Chromium is required for task monitor coverage');
    browser = await chromium.launch({ executablePath, args: [`--disk-cache-dir=${join(root, 'cache')}`] });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(3500);
    const origin = new URL(board.url).origin;
    await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const requests = [];
    page.on('request', request => requests.push(new URL(request.url()).pathname));
    await page.goto(board.url);
    await page.locator('#conn.open').waitFor();
    const article = message => page.locator('article.turn').filter({ has: page.getByText(message, { exact: true }) });
    const openChat = async (title, message) => {
      await page.getByText(title, { exact: true }).first().click();
      await article(message).waitFor();
    };
    await openChat(firstTitle, goal);
    const patchBlock = (block, conversationId = first, turnId = liveId) => bus.emit({ type: 'block', conversationId, turnId, block });
    await run({ page, article, openChat, patchBlock, bus, settings, requests, turn, project, otherProject });
  } finally {
    await browser?.close();
    await board?.close();
    const scratch = realpathSync(root);
    assert.equal(dirname(scratch), realpathSync(tmpRoot));
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
}

test('run pane uses recorded current-turn facts and locates the exact card across duplicate paths and conversations', async () => {
  await withWorkbench({ taskMonitor: true }, async ({ page, openChat, patchBlock, requests, turn }) => {
    await page.evaluate(() => {
      window.monitorLocations = [];
      const focusTurnBlock = H.focusTurnBlock;
      H.focusTurnBlock = (...args) => {
        window.monitorLocations.push([H.state.currentId, ...args]);
        return focusTurnBlock(...args);
      };
    });
    await page.locator('#btn-toggle-right').click();
    const runTab = page.getByRole('tab', { name: '运行', exact: true });
    await runTab.click();
    const monitor = page.getByRole('tabpanel', { name: '运行', exact: true });
    await monitor.getByText(goal, { exact: true }).waitFor();
    await monitor.getByText('核对文件', { exact: true }).waitFor();
    assert.doesNotMatch(await monitor.innerText(), /历史待办已完成|已取消的问题|验证通过/);
    assert.equal(await monitor.locator('progress, [role=progressbar], .progress').count(), 0);
    assert.deepEqual(await page.locator('.panel-tabs [role=tab]').evaluateAll(tabs => tabs.map(t => t.dataset.tab)),
      ['changes','files','site','agents','todo','research']);
    const passiveRequests = requests.length;

    const pending = monitor.getByRole('button', { name: /待回答.*选择哪条验收路径/ });
    await pending.press('Enter');
    assert.deepEqual(await page.evaluate(() => window.monitorLocations), [[first, liveId, 'question ["pending"]']]);
    await pending.focus();
    const approval = turn.blocks.find(b => b.kind === 'approval');
    await monitor.getByRole('button', { name: /待审批.*允许改动指定文件/ }).waitFor();
    patchBlock({ ...approval, decision: 'allow' });
    await monitor.getByRole('button', { name: /待审批/ }).waitFor({ state: 'hidden' });
    assert.equal(await pending.evaluate(el => el === document.activeElement), true);
    const bg = monitor.getByRole('button', { name: /后台.*local-fixture/ });
    await bg.press('Enter');
    assert.deepEqual((await page.evaluate(() => window.monitorLocations)).at(-1), [first, liveId, background().id]);
    assert.deepEqual(requests.slice(passiveRequests).filter(url => url.startsWith('/api/')), []);

    await monitor.getByRole('button', { name: /核对证据/ }).press('Enter');
    await page.locator('#pane-agents').getByText('核对证据', { exact: true }).first().waitFor();
    await runTab.click();
    await monitor.getByRole('button', { name: path, exact: true }).press('Enter');
    await page.locator('#pane-changes .chg-file.flash .add .code').getByText('current-turn-result').waitFor();
    await runTab.click();
    await openChat(otherTitle, otherGoal);
    await monitor.getByText(otherGoal, { exact: true }).waitFor();
    patchBlock({ ...approval, summary: '来自旧会话的迟到审批' });
    const verification = monitor.getByRole('button', { name: '验证失败', exact: true });
    await verification.press('Enter');
    assert.deepEqual((await page.evaluate(() => window.monitorLocations)).at(-1), [other, liveId, 'verification-evidence']);
    assert.equal(await page.locator('article.turn [data-block-id="verification-evidence"]').count(), 1);
    await page.locator('article.turn details.verification-evidence[open]').getByText(/退出码 7.*node --test local\.test\.js/).waitFor();
    assert.doesNotMatch(await monitor.innerText(), /核对文件|待审批|待回答|迟到审批|验证通过/);
    await monitor.getByRole('button', { name: path, exact: true }).press('Enter');
    await page.locator('#pane-changes .chg-file.flash .add .code').getByText('different-conversation-result').waitFor();
  });
});

test('expert evidence keeps native disclosure and focus on live patches and the final turn, without changing Supervisor', async () => {
  await withWorkbench({ expertCards: true }, async ({ page, article, openChat, patchBlock, bus, turn }) => {
    const card = article(goal).locator('.expert-card').filter({ hasText: '核对证据' });
    await card.getByText('委派原因：主会话需要独立复核', { exact: true }).waitFor();
    await card.getByText('派发选择：fixture/selected（设置覆盖）', { exact: true }).waitFor();
    assert.equal(await page.getByRole('tab', { name: '运行', exact: true }).count(), 0);
    const supervisor = article(goal).locator('[data-block-id="supervisor:fixture"]');
    assert.equal(await supervisor.locator('details').count(), 0);
    await supervisor.getByRole('button', { name: /现有 Supervisor 卡片/ }).waitFor();
    const summary = card.locator('details.expert-evidence > summary');
    assert.equal(await summary.evaluate(el => el.parentElement.open), false);
    await summary.press('Enter');
    await card.getByText('第一条过程记录', { exact: true }).waitFor();
    await summary.evaluate(el => { window.originalExpertSummary = el; });
    const updated = expert({ responseModel: 'provider/actual', childTurns: [
      ...expert().childTurns, { ...background(), id: 'child-background' },
    ] });
    patchBlock(updated);
    await card.getByText('供应商回报：provider/actual', { exact: true }).waitFor();
    assert.equal(await summary.evaluate(el => el === window.originalExpertSummary && el === document.activeElement && el.parentElement.open), true);
    const completed = { ...updated, status: 'completed', verdict: 'ISSUES', summary: '检查报告：仍有问题' };
    bus.emit({ type: 'turn', turn: { ...turn, status: 'done', endedAt: at, blocks: turn.blocks.map(b => b.id === expertId ? completed : b) } });
    await card.getByText('ISSUES', { exact: true }).waitFor();
    await card.getByText('检查报告：仍有问题', { exact: true }).waitFor();
    assert.equal(await summary.evaluate(el => el === document.activeElement && el.parentElement.open), true);
    await summary.press('Enter');
    assert.equal(await card.getByText('检查报告：仍有问题', { exact: true }).isVisible(), false);
    await openChat(otherTitle, otherGoal);
    const otherSummary = article(otherGoal).locator('.expert-card details.expert-evidence > summary');
    assert.equal(await otherSummary.evaluate(el => el.parentElement.open), false);
  });
});

test('general settings expose independent off-by-default flags and restore the legacy todo and expert views', async () => {
  await withWorkbench(undefined, async ({ page, article, settings }) => {
    await page.locator('#btn-toggle-right').click();
    const todoTab = page.getByRole('tab', { name: '待办', exact: true });
    await todoTab.click();
    const pane = page.locator('#pane-todo');
    const flag = key => page.getByRole('switch', { name: flagNames[key], exact: true });
    await pane.getByRole('heading', { name: '待办', exact: true }).waitFor();
    await pane.locator('.progress').waitFor();
    assert.equal(await article(goal).locator('.expert-card').count(), 0);
    await page.locator('#btn-settings').click();
    await page.getByText('外观和输入习惯。', { exact: true }).waitFor();
    for (const key of Object.keys(flagNames)) assert.equal(await flag(key).isChecked(), false, `${key} defaults off`);
    for (const key of ['taskMonitor', 'expertCards', 'conversationStatus', 'queueBar']) {
      const response = page.waitForResponse(r => new URL(r.url()).pathname === '/api/chat/settings' && r.request().method() === 'POST');
      await flag(key).press('Space');
      const saved = await response;
      assert.equal(saved.status(), 200);
      assert.deepEqual(saved.request().postDataJSON(), { features: { [key]: true } });
      assert.equal(settings.get().features[key], true);
    }
    await page.waitForFunction(() => document.getElementById('tab-todo').textContent === '运行' &&
      document.querySelector('#pane-todo .run-monitor') && document.querySelector('#chat .expert-card'));
    for (const key of ['turnReview', 'deliverySummary']) assert.equal(await flag(key).isChecked(), false);
    for (const key of ['taskMonitor', 'expertCards']) {
      const response = page.waitForResponse(r => new URL(r.url()).pathname === '/api/chat/settings' && r.request().method() === 'POST');
      await flag(key).press('Space');
      assert.equal((await response).status(), 200);
    }
    assert.equal(await flag('conversationStatus').isChecked(), true);
    assert.equal(await flag('queueBar').isChecked(), true);
    await page.keyboard.press('Escape');
    await todoTab.waitFor();
    await pane.locator('.progress').waitFor();
    assert.equal(await article(goal).locator('.expert-card').count(), 0);
  });
});

test('queue actions and run entries reflow at narrow width with their keyboard controls intact', async () => {
  await withWorkbench({ taskMonitor: true, queueBar: true }, async ({ page }) => {
    const row = page.locator('.send-queue-item[data-steer-id]');
    const actions = row.locator('.send-queue-actions');
    await actions.waitFor();
    /** True when the buttons fit beside the message on a single grid row. */
    const sameLine = () => row.evaluate(el => {
      const bounds = name => el.querySelector(name).getBoundingClientRect();
      return Math.abs(bounds('.send-queue-text').top - bounds('.send-queue-actions').top) < 10;
    });
    assert.equal(await sameLine(), true);
    await page.setViewportSize({ width: 430, height: 760 });
    assert.equal(await sameLine(), false);
    assert.equal(await row.evaluate(el => el.querySelector('.send-queue-actions').getBoundingClientRect().top >=
      el.querySelector('.send-queue-text').getBoundingClientRect().bottom), true);
    assert.equal(await row.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
    const recall = actions.getByRole('button', { name: /移回编辑/ });
    await recall.focus();
    await page.keyboard.press('Tab');
    assert.equal(await actions.evaluate(el => el.contains(document.activeElement)), true);
    await page.locator('#btn-toggle-right').click();
    await page.getByRole('tab', { name: '运行', exact: true }).press('Enter');
    const monitor = page.getByRole('tabpanel', { name: '运行', exact: true });
    await monitor.getByRole('button', { name: path, exact: true }).waitFor();
    assert.equal(await monitor.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
    assert.equal(await monitor.getByRole('button', { name: /后台/ }).evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length), 1);
  });
});

/** Enter the actual file pane from the Workbench tab bar. */
async function openFiles(page) {
  await page.locator('#btn-toggle-right').click();
  await page.getByRole('tab', { name: '文件', exact: true }).press('Enter');
  return page.locator('#pane-files');
}

/** Hold a completed server response so the browser can change scope before reading it. */
async function holdExplorerResponse(page, url, accept = () => true) {
  const waiting = Promise.withResolvers(), release = Promise.withResolvers(), sent = Promise.withResolvers();
  await page.route(url, async route => {
    if (!accept(route.request())) return route.fallback();
    try {
      const response = await route.fetch({ timeout: 3500 });
      waiting.resolve(response.status());
      await release.promise;
      await route.fulfill({ response });
      sent.resolve();
    } catch (error) {
      waiting.reject(error);
      sent.reject(error);
    }
  });
  return { waiting: waiting.promise, release: release.resolve, sent: sent.promise };
}

test('file tree refresh re-reads expanded paginated branches and retains the preview, selection and refresh focus', async () => {
  await withWorkbench(undefined, async ({ page, project, requests, openChat }) => {
    const folder = join(project, 'src', 'zz-deep');
    mkdirSync(folder, { recursive: true });
    for (let i = 0; i < 150; i++) mkdirSync(join(project, 'src', `folder-${i}`));
    const file = join(folder, 'preview.txt');
    writeFileSync(file, 'original preview snapshot');
    const pane = await openFiles(page);
    await pane.locator('summary[title="src"]').press('Enter');
    await pane.getByRole('button', { name: '加载更多', exact: true }).press('Enter');
    const branch = pane.locator('summary[title="src/zz-deep"]');
    await branch.press('Enter');
    const previewFile = pane.getByRole('button', { name: 'preview.txt', exact: true });
    await previewFile.press('Enter');
    const preview = pane.locator('#file-preview');
    await preview.getByText('original preview snapshot', { exact: true }).waitFor();
    const close = preview.getByRole('button', { name: '关闭预览', exact: true });
    await close.evaluate(el => { window.readPreviewClose = el; });
    const refresh = pane.getByRole('button', { name: '刷新目录', exact: true });
    await refresh.evaluate(el => { window.filesRefresh = el; });
    const countPreviews = () => requests.filter(url => url === '/api/explorer/preview').length;
    const before = countPreviews();

    writeFileSync(file, 'version written after reading');
    writeFileSync(join(folder, 'new-child.txt'), 'new file in the expanded branch');
    await refresh.press('Enter');
    await pane.getByRole('button', { name: 'new-child.txt', exact: true }).waitFor();
    assert.equal(await branch.evaluate(el => el.parentElement.open), true);
    assert.equal(await refresh.evaluate(el => el === window.filesRefresh && el === document.activeElement), true);
    assert.equal(await close.evaluate(el => el === window.readPreviewClose), true);
    assert.equal(await previewFile.evaluate(el => el.classList.contains('chosen')), true);
    assert.equal(await preview.getByText('original preview snapshot', { exact: true }).isVisible(), true);
    assert.equal(countPreviews(), before);
    await previewFile.press('Enter');
    await preview.getByText('version written after reading', { exact: true }).waitFor();

    // Even with the same project, a different conversation starts with a fresh view.
    await openChat(otherTitle, otherGoal);
    assert.equal(await pane.locator('summary[title="src"]').evaluate(el => el.parentElement.open), false);
    assert.equal(await preview.isVisible(), false);
  });
});

test('file tree discards directory and preview responses from the previous project during a conversation switch', async () => {
  await withWorkbench(undefined, async ({ page, project, otherProject, article }) => {
    const sameName = 'same-name.txt';
    writeFileSync(join(project, sameName), 'old project preview');
    writeFileSync(join(otherProject, sameName), 'new project preview');
    writeFileSync(join(project, 'old-only.txt'), 'old project entry');
    writeFileSync(join(otherProject, 'new-only.txt'), 'new project entry');
    const pane = await openFiles(page);
    const file = pane.getByRole('button', { name: sameName, exact: true });
    await file.waitFor();
    const oldProject = request => request.postDataJSON()?.project === project;
    const oldPreview = await holdExplorerResponse(page, '**/api/explorer/preview', oldProject);
    const oldListing = await holdExplorerResponse(page, '**/api/explorer/list', oldProject);
    const nextChat = await holdExplorerResponse(page, `**/api/chat/conversations/${other}`);
    try {
      await file.press('Enter');
      assert.equal(await oldPreview.waiting, 200);
      await pane.getByRole('button', { name: '刷新目录', exact: true }).press('Enter');
      assert.equal(await oldListing.waiting, 200);
      await page.getByText(otherTitle, { exact: true }).first().click();
      assert.equal(await nextChat.waiting, 200);
      oldListing.release();
      oldPreview.release();
      await Promise.all([oldListing.sent, oldPreview.sent]);
      await page.evaluate(() => new Promise(requestAnimationFrame));
      assert.doesNotMatch(await pane.innerText(), /old-only\.txt|old project preview|正在读取文件/);

      nextChat.release();
      await nextChat.sent;
      await article(otherGoal).waitFor();
      await pane.getByRole('button', { name: 'new-only.txt', exact: true }).waitFor();
      assert.equal(await pane.locator('#file-preview').isVisible(), false);
      await file.press('Enter');
      await pane.getByText('new project preview', { exact: true }).waitFor();
      assert.doesNotMatch(await pane.innerText(), /old-only\.txt|old project preview/);
    } finally {
      nextChat.release();
      oldListing.release();
      oldPreview.release();
    }
  }, { separateProject: true });
});
