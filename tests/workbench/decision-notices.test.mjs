/* Exercise decision notices and exact navigation in Chromium over Workbench HTTP and SSE. */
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

const currentId = 'decision-current';
const otherId = 'decision-other';
const historyId = 'turn ["history"]';
const liveId = 'live';
const sharedBlockId = 'tool:read ["shared"]';

/** Serve local conversations and allow the page to use the real Workbench UI and event stream. */
async function fixture(t, { enhanced = true, desktop = false } = {}) {
  const root = mkdtempSync(join(tmpRoot, 'decision-notices-'));
  let board, browser;
  t.after(async () => {
    await browser?.close();
    await board?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const project = join(root, 'project');
  mkdirSync(project);
  const bus = createEventBus();
  const settings = loadSettings(join(root, 'runtime'), bus);
  if (enhanced) settings.update({ features: { conversationStatus: true } });
  const stamp = new Date().toISOString();
  const conversation = { id: currentId, project, title: '当前会话', origin: 'user', lastStatus: 'running', updatedAt: stamp };
  const other = { ...conversation, id: otherId, title: '另一会话' };
  const tool = { kind: 'tool', id: sharedBlockId, name: 'read', args: { path: 'fixture.txt' }, result: '测试内容',
    status: 'done', startedAt: stamp, endedAt: stamp };
  const oldTurn = { id: historyId, conversationId: currentId, userText: '历史轮', status: 'done',
    startedAt: stamp, endedAt: stamp, attachments: [], blocks: [tool] };
  const conversations = new Map([[currentId, conversation], [otherId, other]]);
  const turns = new Map([[currentId, [
    { ...oldTurn, id: 'older', userText: '更早一轮' }, oldTurn,
    { ...oldTurn, id: liveId, userText: '当前轮', status: 'running', endedAt: null,
      blocks: [{ kind: 'text', id: 'long-text', text: '对话正文\n\n'.repeat(90) }] },
  ]], [otherId, [{ ...oldTurn, conversationId: otherId, id: liveId, userText: '另一会话的轮', status: 'running', endedAt: null, blocks: [] }]]]);
  const posts = [];
  const chat = {
    engine: {
      listConversations: () => [...conversations.values()],
      getConversation: id => ({ conversation: conversations.get(id), turns: turns.get(id) }),
      compact: async () => {},
    },
    settings, bus, models: { list: () => [] }, skills: { list: () => [] },
  };
  board = await startWorkbench({}, { port: 0, chat });
  const { chromium } = await import(pathToFileURL(join(requirePlaywrightRoot(), 'playwright/node_modules/playwright/index.mjs')));
  const executablePath = localChromium();
  assert.ok(executablePath, 'Expected the installed local Chromium headless shell');
  browser = await chromium.launch({ executablePath });
  const page = await browser.newPage({ viewport: { width: 1300, height: 820 } });
  page.setDefaultTimeout(5000);
  const entry = new URL(board.url);
  await page.addInitScript(({ id, desktop, key }) => {
    if (!localStorage.getItem('zh.v2.current')) localStorage.setItem('zh.v2.current', id);
    if (!desktop) return;
    let onClick;
    window.nativeNotices = [];
    window.openNativeNotice = target => onClick(target);
    window.harnessDesktop = {
      isDesktop: true, sessionKey: () => key,
      notify: notice => window.nativeNotices.push(notice),
      onOpenConversation: callback => { onClick = callback; },
    };
  }, { id: currentId, desktop, key: new URLSearchParams(entry.hash.slice(1)).get('key') });
  await page.route('**/*', route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== entry.origin) return route.abort();
    if (url.pathname === '/api/chat/skills/route-preview') return route.fulfill({ json: { selected: [] } });
    if (req.method() === 'POST' && url.pathname.startsWith('/api/chat/') && url.pathname !== '/api/chat/events') posts.push(url.pathname);
    return route.continue();
  });
  await page.goto(board.url);
  await page.locator('#conn.open').waitFor();
  await page.getByText('当前轮', { exact: true }).waitFor();
  return { page, bus, conversations, turns, posts };
}

/** Publish the same live request identifiers that the engine projects to the sidebar. */
function announce(f, conversationId, blocks) {
  const decisions = blocks.map(block => ({
    kind: block.kind, requestId: block.approvalId ?? block.questionId, turnId: liveId,
  }));
  const kind = decisions.some(d => d.kind === 'question') ? 'awaiting-answer' : 'awaiting-approval';
  const conversation = { ...f.conversations.get(conversationId), lastStatus: kind, statusView: { kind, decisions } };
  f.conversations.set(conversationId, conversation);
  f.bus.emit({ type: 'conversation', conversation });
}

/** Persist the fixture's renderable block and send it over the real event connection. */
function emitBlock(f, conversationId, block) {
  const turn = f.turns.get(conversationId).find(turn => turn.id === liveId);
  const i = turn.blocks.findIndex(item => item.id === block.id);
  if (i < 0) turn.blocks.push(block); else turn.blocks[i] = block;
  f.bus.emit({ type: 'block', conversationId, turnId: liveId, block });
}

/** Give each notification a user-visible message distinct from its request and block IDs. */
function decision(kind, requestId, text) {
  const id = `${kind}:${requestId}`;
  return kind === 'approval'
    ? { kind, id, approvalId: requestId, decision: 'pending', toolName: 'write', summary: text }
    : { kind, id, questionId: requestId, question: text, choices: ['会填进草稿的选项'] };
}

/** Reproduce both chat-turn notification sources with their existing content and explicit source. */
function hostNotice(f, title, body, { source = 'chat-turn', conversationId = currentId } = {}) {
  f.bus.emit({ type: 'notification', title, body, level: title === '本轮出错' ? 'error' : 'warning',
    ...(source === null ? {} : { source }), conversationId });
}

/** Make the active turn start after page load, so it can trigger the old direct approval path. */
function startCurrentTurn(f) {
  const turn = f.turns.get(currentId).find(turn => turn.id === liveId);
  turn.startedAt = new Date().toISOString();
  f.bus.emit({ type: 'turn', turn });
}

/** Send a fresh running-to-done transition that previously produced a verification toast. */
function finishVerified(f) {
  const turn = { ...f.turns.get(currentId).find(turn => turn.id === liveId), id: 'verified-live', blocks: [], userText: '验收轮' };
  f.bus.emit({ type: 'turn', turn });
  f.bus.emit({ type: 'turn', turn: { ...turn, status: 'done', endedAt: new Date().toISOString(),
    verification: { state: 'passed', checks: [{ toolId: 'verify', command: 'node --test fixture.test.js', exitCode: 0 }] } } });
}

/** Wait for the renderer to receive the burst and run its existing 600 ms notification timers. */
async function settle(f) {
  const seq = f.bus.since(0).at(-1)?.seq ?? 0;
  await f.page.waitForFunction(seq => H.state.lastSeq >= seq, seq);
  await f.page.evaluate(() => new Promise(resolve => setTimeout(resolve, 620)));
}

/** Select a notification by its body so approval and answer can target the same conversation. */
function toast(page, text) {
  return page.locator('#toasts .toast').filter({ hasText: text });
}

/** Observe the exact target that receives keyboard focus after an explicit View action. */
async function expectBlockFocus(page, conversationId, blockId) {
  await page.waitForFunction(({ conversationId, blockId }) => {
    const active = document.activeElement;
    return H.state.currentId === conversationId && active.dataset.blockId === blockId
      && active.closest('[data-turn-id]')?.dataset.turnId === 'live';
  }, { conversationId, blockId });
}

test('an exact block jump opens only its ancestor disclosures and focuses the block', async t => {
  const { page } = await fixture(t);
  const input = page.locator('#input');
  await input.fill('正在编辑的草稿');
  const result = await page.evaluate(({ turnId, blockId }) => {
    const scroll = document.getElementById('chat-scroll');
    scroll.scrollTop = scroll.scrollHeight;
    const before = scroll.scrollTop;
    const turn = document.querySelector(`[data-turn-id="${CSS.escape(turnId)}"]`);
    const block = turn.querySelector(`[data-block-id="${CSS.escape(blockId)}"]`);
    const outer = block.closest('details');
    const inner = document.createElement('details');
    inner.className = 'process-group';
    const summary = document.createElement('summary');
    summary.textContent = '子过程';
    block.replaceWith(inner);
    inner.append(summary, block);
    const untouched = document.querySelector('[data-turn-id="older"] details.turn-process');
    const missing = H.focusTurnBlock(turnId, 'not-rendered');
    const keptInput = document.activeElement.id === 'input' && scroll.scrollTop === before;
    const found = H.focusTurnBlock(turnId, blockId);
    return { missing, keptInput, found, outer: outer.open, inner: inner.open, untouched: untouched.open,
      focused: document.activeElement === block, moved: scroll.scrollTop < before };
  }, { turnId: historyId, blockId: sharedBlockId });
  assert.deepEqual(result, { missing: false, keptInput: true, found: true, outer: true, inner: true, untouched: false, focused: true, moved: true });
  assert.equal(await input.inputValue(), '正在编辑的草稿');
});

test('browser coalesces overlapping decisions and preserves an active draft, composition and scroll', async t => {
  const f = await fixture(t);
  const { page } = f;
  const input = page.locator('#input');
  startCurrentTurn(f);
  await page.waitForFunction(seq => H.state.lastSeq >= seq, f.bus.since(0).at(-1).seq);
  await input.fill('正在输入的原草稿');
  const before = await input.evaluate(el => {
    el.setSelectionRange(2, 5);
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '输' }));
    document.getElementById('chat-scroll').scrollTop = 213;
    return [el.selectionStart, el.selectionEnd, document.getElementById('chat-scroll').scrollTop];
  });
  const approval = decision('approval', 'approve', '确认写入项目');
  const question = decision('question', 'question', '确认运行范围');
  const settled = decision('approval', 'settled', '审批已经决定');
  const cancelled = decision('question', 'cancelled', '问题已经取消');
  const stale = decision('question', 'stale', '投影中没有此请求');
  announce(f, currentId, [approval, question, settled, cancelled]);
  for (const block of [settled, { ...settled, decision: 'deny' }, settled, cancelled,
    { ...cancelled, answer: null, cancelled: true }, cancelled, stale, approval, question, approval, question]) {
    emitBlock(f, currentId, block);
  }
  hostNotice(f, '等待审批', '宿主重复审批通知');
  await settle(f);

  assert.deepEqual(await page.locator('#toasts .toast-text').allTextContents(), [
    '当前会话 · 等待审批：write：确认写入项目',
    '当前会话 · 等待回答：确认运行范围',
  ]);
  assert.deepEqual(await input.evaluate(el => [
    el.selectionStart, el.selectionEnd, document.getElementById('chat-scroll').scrollTop,
    document.activeElement === el, H.composer.ownsImeKey({ target: el }),
  ]), [...before, true, true]);
  assert.equal(await input.inputValue(), '正在输入的原草稿');
  assert.deepEqual(f.posts, []);
  await input.evaluate(el => el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })));
  await toast(page, '确认写入项目').getByRole('button', { name: '查看', exact: true }).click();
  await expectBlockFocus(page, currentId, approval.id);
  await toast(page, '确认运行范围').getByRole('button', { name: '查看', exact: true }).click();
  await expectBlockFocus(page, currentId, question.id);
  assert.equal(await input.inputValue(), '正在输入的原草稿');
  assert.deepEqual(f.posts, []);

  await page.reload();
  await page.locator('#conn.open').waitFor();
  await settle(f);
  assert.equal(await page.locator('#toasts .toast').count(), 0, 'completed or already notified replay produces no toast');
  assert.equal(await input.inputValue(), '正在输入的原草稿');
});

test('the browser View action awaits the target conversation and respects a newer selection', async t => {
  const f = await fixture(t);
  const { page } = f;
  const input = page.locator('#input');
  await input.fill('本会话保留');
  await page.evaluate(id => {
    sessionStorage.setItem(`zh.v2.draft.${id}`, '另一会话原草稿');
    const open = H.actions.open;
    H.actions.open = (...args) => { window.decisionOpen = args; return open(...args); };
  }, otherId);
  const first = decision('question', 'foreign', '另一会话待回答');
  const delayed = decision('approval', 'delayed', '另一会话待审批');
  announce(f, otherId, [first, delayed]);
  emitBlock(f, otherId, first);
  emitBlock(f, otherId, delayed);
  const view = text => toast(page, text).getByRole('button', { name: '查看', exact: true });
  await view(first.question).waitFor();
  assert.equal(await page.evaluate(() => H.state.currentId), currentId);
  await view(first.question).click();
  await expectBlockFocus(page, otherId, first.id);
  assert.deepEqual(await page.evaluate(() => window.decisionOpen), [otherId, { turnId: liveId }]);
  assert.equal(await input.inputValue(), '另一会话原草稿');
  await page.evaluate(id => H.actions.open(id), currentId);
  assert.equal(await input.inputValue(), '本会话保留');

  await page.evaluate(id => {
    const original = H.api.conversation;
    H.api.conversation = target => target === id
      ? new Promise(resolve => { window.finishDecisionOpen = async () => resolve(await original(target)); })
      : original(target);
    const focus = H.focusTurnBlock;
    H.focusTurnBlock = (...args) => { window.lateDecisionFocus = args; return focus(...args); };
  }, otherId);
  await view(delayed.summary).click();
  await page.waitForFunction(() => typeof window.finishDecisionOpen === 'function');
  await page.evaluate(async id => { await H.actions.open(id); await window.finishDecisionOpen(); }, currentId);
  assert.equal(await page.evaluate(() => H.state.currentId), currentId);
  assert.equal(await page.evaluate(() => window.lateDecisionFocus), undefined);
  assert.equal(await input.inputValue(), '本会话保留');
  assert.deepEqual(f.posts, []);
});

test('enhanced desktop sends only native decisions and each click targets its own request after reload', async t => {
  const f = await fixture(t, { desktop: true });
  const { page } = f;
  const approval = decision('approval', 'desktop-approval', '桌面审批正文');
  const question = decision('question', 'desktop-question', '桌面问题正文');
  startCurrentTurn(f);
  announce(f, currentId, [approval, question]);
  emitBlock(f, currentId, approval);
  emitBlock(f, currentId, question);
  hostNotice(f, '等待审批', '桌面宿主旧审批');
  hostNotice(f, '本轮出错', '桌面宿主旧错误');
  finishVerified(f);
  await settle(f);
  const notices = await page.evaluate(() => window.nativeNotices);
  assert.deepEqual(notices.map(n => n.title), ['当前会话 · 等待审批', '当前会话 · 等待回答']);
  assert.equal(await page.locator('#toasts .toast').count(), 0);
  assert.equal(await page.locator('#input').evaluate(el => document.activeElement === el), true);

  await page.reload();
  await page.locator('#conn.open').waitFor();
  await settle(f);
  assert.deepEqual(await page.evaluate(() => window.nativeNotices), []);
  await page.evaluate(target => window.openNativeNotice(target), notices[0].conversationId);
  await expectBlockFocus(page, currentId, approval.id);
  await page.evaluate(target => window.openNativeNotice(target), notices[1].conversationId);
  await expectBlockFocus(page, currentId, question.id);
  assert.deepEqual(f.posts, []);
});

test('enhanced mode silences verification and marked legacy events while generic and manual notices remain', async t => {
  const f = await fixture(t);
  const { page } = f;
  finishVerified(f);
  hostNotice(f, '等待审批', '来自轮次的审批');
  hostNotice(f, '本轮出错', '来自轮次的错误');
  hostNotice(f, '等待审批', '来自通用功能的审批', { source: null });
  hostNotice(f, '本轮出错', '来自通用功能的错误', { source: null });
  await settle(f);
  assert.deepEqual(await page.locator('#toasts .toast-text').allTextContents(), [
    '等待审批：来自通用功能的审批', '本轮出错：来自通用功能的错误',
  ]);
  await page.evaluate(() => H.actions.compact());
  assert.equal(await toast(page, '上下文已压缩').count(), 1);
  assert.deepEqual(f.posts, [`/api/chat/conversations/${currentId}/compact`]);
});

test('disabling enhanced mode keeps direct approval, verified completion and host notifications', async t => {
  const f = await fixture(t, { enhanced: false });
  const { page } = f;
  const approval = decision('approval', 'legacy', '默认审批');
  const question = decision('question', 'legacy-question', '旧模式仍使用提问卡片');
  startCurrentTurn(f);
  emitBlock(f, currentId, approval);
  emitBlock(f, currentId, question);
  finishVerified(f);
  hostNotice(f, '等待审批', '旧宿主审批');
  hostNotice(f, '本轮出错', '旧宿主错误');
  await settle(f);
  assert.deepEqual(await page.locator('#toasts .toast-text').allTextContents(), [
    '待审批 · 1 项', '验证通过 · 1/1', '等待审批：旧宿主审批', '本轮出错：旧宿主错误',
  ]);
  assert.equal(await page.getByText(question.question, { exact: true }).count(), 1);
  assert.deepEqual(f.posts, []);
});
