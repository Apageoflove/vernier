/* Exercise plan and clarification actions in the real Workbench against deterministic HTTP and SSE fixtures. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { createEventBus, loadSettings } from '../../src/chat/store.ts';
import { localChromium } from '../../src/workbench/preview-chromium.ts';
import { startWorkbench } from '../../src/workbench/server.ts';
import { tmpRoot } from '../helpers/platform.ts';
import { requirePlaywrightRoot } from './playwright-root.mjs';

const primaryId = 'coding-plan';
const otherId = 'other-coding';
const startedAt = '2026-12-10T12:00:00.000Z';
const finishedAt = '2026-12-10T12:00:02.000Z';
const approveName = '批准并执行';
const dismissName = '放弃计划';

/** Serve the current renderer and real chat event stream, with no model behind the send endpoint. */
async function withChat(run, features = {}) {
  const scratch = mkdtempSync(join(tmpRoot, 'plan-clarify-'));
  const runtime = join(scratch, 'runtime');
  const project = join(scratch, 'project');
  mkdirSync(project);
  const bus = createEventBus();
  const settings = loadSettings(runtime, bus);
  settings.update({ features: { planGate: true, ...features } });
  const conversations = new Map([
    [primaryId, { id: primaryId, title: '计划审查会话', project, origin: 'user', mode: 'chat', lastStatus: 'idle', updatedAt: finishedAt }],
    [otherId, { id: otherId, title: '其他 Coding 会话', project, origin: 'user', mode: 'chat', lastStatus: 'idle', updatedAt: finishedAt }],
  ]);
  const history = new Map([[primaryId, []], [otherId, []]]);
  const chat = {
    engine: {
      listConversations: () => [...conversations.values()],
      getConversation: id => ({ conversation: conversations.get(id), turns: history.get(id) }),
    },
    settings, bus, models: { list: () => [] }, skills: { list: () => [] },
  };
  let board, browser;
  try {
    board = await startWorkbench({}, { port: 0, chat });
    const tools = requirePlaywrightRoot();
    const { chromium } = await import(pathToFileURL(join(tools, 'playwright/node_modules/playwright/index.mjs')));
    browser = await chromium.launch({ executablePath: localChromium() });
    const page = await browser.newPage({ viewport: { width: 1320, height: 860 } });
    page.setDefaultTimeout(4000);
    const origin = new URL(board.url).origin;
    const requests = [];
    let respond = () => ({ status: 500, json: { error: '未安排此发送请求' } });
    await page.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      // Exercise current Svelte sources during a local rebuild without replacing shared assets.
      if (url.pathname === '/workspace.js' && process.env.TRUTINA_UI_MODULES) {
        const { compileEntry } = await import('./next-composer-fixture.mjs');
        const entry = readFileSync(new URL('../../presentation/workspace.ts', import.meta.url), 'utf8');
        const body = await compileEntry(entry.replace(/import ['"]\.\/workspace\.css['"];?/, ''));
        return route.fulfill({ contentType: 'text/javascript', body });
      }
      const send = /^\/api\/chat\/conversations\/([^/]+)\/send$/.exec(url.pathname);
      if (!send || request.method() !== 'POST') return route.continue();
      const id = decodeURIComponent(send[1]);
      const { requestId, ...body } = request.postDataJSON();
      requests.push({ id, body });
      assert.equal(typeof requestId, 'string');
      return route.fulfill(await respond(id, body));
    });
    /** Put a host turn into its conversation and publish its projection over SSE. */
    function put(turn) {
      const turns = history.get(turn.conversationId);
      const at = turns.findIndex(old => old.id === turn.id);
      if (at < 0) turns.push(turn);
      else turns[at] = turn;
      bus.emit({ type: 'turn', turn });
    }
    /** Publish the host's separate conversation status update. */
    function status(id, lastStatus) {
      const conversation = { ...conversations.get(id), lastStatus };
      conversations.set(id, conversation);
      bus.emit({ type: 'conversation', conversation });
    }
    /** Open the selected conversation through the real sidebar. */
    async function open(id) {
      await page.getByText(conversations.get(id).title, { exact: true }).first().click();
      await page.waitForFunction(value => localStorage.getItem('zh.v2.current') === value, id);
      await page.locator('#chat > .loading').waitFor({ state: 'detached' });
    }
    await page.goto(board.url);
    await page.locator('#conn.open').waitFor();
    const article = userText => page.locator('#chat > article.turn').filter({
      has: page.getByText(userText, { exact: true }),
    });
    await run({ page, article, project, put, status, open, requests, settings, bus,
      onSend: handler => { respond = handler; } });
  } finally {
    try {
      try { await browser?.close(); }
      finally { await board?.close(); }
    } finally {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
    }
  }
}

/** Give the tests independent host projections for a draft, an execution, or normal Coding. */
function turn(id, userText, overrides = {}) {
  return { id, conversationId: primaryId, userText, status: 'done', startedAt, endedAt: finishedAt,
    attachments: [], usage: null, undone: false, blocks: [], ...overrides };
}

/** Give a plan optional final text without simulating any tool execution. */
function draft(project, id, userText, text, overrides = {}) {
  return turn(id, userText, {
    planReview: { kind: 'draft', project },
    blocks: text === undefined ? [] : [{ kind: 'text', id: `${id}:final`, text }],
    ...overrides,
  });
}

/** Scope a Workbench action to the particular rendered user turn. */
function button(article, name) {
  return article.getByRole('button', { name, exact: true });
}

test('plan starts from explicit /plan and only the latest completed draft can be approved', async () => {
  await withChat(async ({ page, article, project, put, status, open, requests, onSend }) => {
    const old = draft(project, 'older', '/plan 旧任务', '旧草案文本');
    const latest = draft(project, 'review [latest]', '/plan 审查发布脚本', '最新草案的完整最终文本');
    const execution = turn('execution', '执行发布脚本计划', {
      status: 'running', endedAt: null, planReview: { kind: 'execution', draftTurnId: latest.id },
    });
    put(old);
    await open(primaryId);
    const composer = page.locator('#input');
    onSend((id, body) => {
      if (body.text === latest.userText && !body.delivery) {
        status(id, 'running');
        put({ ...latest, status: 'running', endedAt: null, blocks: [] });
        return { json: { turnId: latest.id } };
      }
      if (body.planAction?.kind === 'approve') {
        status(id, 'running');
        put(execution);
        return { json: { turnId: execution.id } };
      }
      return { status: 400, json: { error: '夹具收到非预期请求' } };
    });
    await composer.fill(latest.userText);
    await composer.press('Enter');
    const current = article(latest.userText);
    await current.waitFor();
    assert.equal(await button(current, approveName).count(), 0);
    assert.equal(await button(article(old.userText), approveName).count(), 0, 'a new draft invalidates approval of the previous one');
    assert.deepEqual(requests, [{ id: primaryId, body: { text: latest.userText } }]);

    await composer.fill('/plan 修改为先核对 SHA');
    await composer.press('Enter');
    await page.getByRole('alert').filter({ hasText: /运行|结束/ }).waitFor();
    assert.equal(await composer.inputValue(), '/plan 修改为先核对 SHA');
    assert.equal(requests.length, 1, 'a busy /plan may not become a steer or queued request');
    put(latest);
    status(primaryId, 'idle');
    await current.getByText('最新草案的完整最终文本', { exact: true }).waitFor();
    const approve = button(current, approveName);
    await approve.waitFor();
    assert.equal(await button(current, dismissName).isEnabled(), true);
    await approve.press('Enter');
    const currentExecution = article(execution.userText);
    await currentExecution.waitFor();
    assert.deepEqual(requests[1], { id: primaryId, body: { text: '', planAction: { kind: 'approve', turnId: latest.id } } });
    assert.equal(await composer.inputValue(), '/plan 修改为先核对 SHA');
    assert.equal(await approve.count(), 0);
    await button(currentExecution, '查看计划').press('Enter');
    assert.equal(await current.getByText('最新草案的完整最终文本', { exact: true }).isVisible(), true);
    assert.equal(await composer.inputValue(), '/plan 修改为先核对 SHA');
  });
});

test('plan dismisses a latest draft without final text and rejects stale or failed actions without losing the draft', async () => {
  await withChat(async ({ page, article, project, put, open, requests, onSend }) => {
    const old = draft(project, 'latest-before-switch', '/plan 第一版', '可审查的第一版');
    const newer = draft(project, 'newer', '/plan 修改内容', ' \n ');
    put(old);
    await open(primaryId);
    const composer = page.locator('#input');
    await composer.fill('还在编辑的输入');
    const previous = await button(article(old.userText), approveName).elementHandle();
    put(newer);
    const row = article(newer.userText);
    await row.waitFor();
    assert.equal(await button(row, approveName).count(), 0, 'a done draft without final text is not executable');
    assert.equal(await button(article(old.userText), approveName).count(), 0);
    assert.equal(await previous.evaluate(control => control.isConnected), false);
    await previous.evaluate(control => control.click());
    await page.getByRole('status').filter({ hasText: /过期|最新/ }).waitFor();
    assert.equal(await composer.inputValue(), '还在编辑的输入');
    assert.equal(requests.length, 0, 'a detached control must not approve a later draft');

    onSend(() => {
      if (requests.length === 1) return { status: 409, json: { error: '宿主拒绝，计划状态已更新' } };
      put({ ...newer, planReview: { ...newer.planReview, dismissed: true } });
      return { json: { turnId: newer.id } };
    });
    const dismiss = button(row, dismissName);
    await dismiss.press('Enter');
    await page.getByRole('alert').filter({ hasText: '宿主拒绝，计划状态已更新' }).waitFor();
    assert.equal(await composer.inputValue(), '还在编辑的输入');
    await dismiss.press('Enter');
    await row.getByText('计划已放弃', { exact: true }).waitFor();
    assert.deepEqual(requests, Array.from({ length: 2 }, () =>
      ({ id: primaryId, body: { text: '', planAction: { kind: 'dismiss', turnId: newer.id } } })));
    assert.equal(await dismiss.count(), 0);
    assert.equal(await composer.inputValue(), '还在编辑的输入');

    const revision = draft(project, 'revised-after-dismiss', '/plan 放弃后重新准备', undefined, { status: 'running', endedAt: null });
    onSend(() => {
      put(revision);
      return { json: { turnId: revision.id } };
    });
    await composer.fill(revision.userText);
    await composer.press('Enter');
    await article(revision.userText).waitFor();
    assert.deepEqual(requests.at(-1), { id: primaryId, body: { text: revision.userText } });
  });
});

/** Keep the rendered block ID distinct from the ID accepted by the send API. */
function question(id, label) {
  return { kind: 'question', id: `card [${id}]`, questionId: id, question: label, choices: ['按原方案'] };
}

/** Target a particular visible question even when multiple cards have the same option label. */
function choice(page, label) {
  return page.locator('.blk.question').filter({ has: page.getByText(label, { exact: true }) })
    .getByRole('button', { name: '按原方案', exact: true });
}

test('clarify sends the matching question only once and keeps the composer untouched', async () => {
  await withChat(async ({ page, project, put, status, open, requests, onSend }) => {
    const first = question('question-first', '第一个问题的原方案？');
    const second = question('question-second', '第二个问题的原方案？');
    const waiting = turn('two-questions', '并行澄清', { status: 'running', endedAt: null, blocks: [first, second] });
    const next = question('question-next', '后一轮也有同名选项？');
    const otherQuestion = question('question-other', '另一会话也有同名选项？');
    put(turn('other-question', '另一个会话的问题', { conversationId: otherId, status: 'running', endedAt: null, blocks: [otherQuestion] }));
    put(waiting);
    status(primaryId, 'awaiting-answer');
    status(otherId, 'awaiting-answer');
    await open(primaryId);
    const composer = page.locator('#input');
    await composer.fill('不应发出的草稿和附注');
    await composer.evaluate(el => el.setSelectionRange(1, 4));
    const responseGate = Promise.withResolvers();
    onSend(async () => {
      await responseGate.promise;
      return { json: { turnId: waiting.id } };
    });
    const chosen = choice(page, second.question);
    const oldButton = await chosen.elementHandle();
    const isSend = request => new URL(request.url()).pathname.endsWith('/send') && request.method() === 'POST';
    try {
      await Promise.all([page.waitForRequest(isSend), chosen.press('Enter')]);
      assert.deepEqual(requests, [{ id: primaryId, body: { text: '按原方案', questionId: second.questionId } }]);
      assert.equal(await composer.inputValue(), '不应发出的草稿和附注');
      assert.deepEqual(await composer.evaluate(el => [el.selectionStart, el.selectionEnd]), [1, 4]);
      assert.equal(await choice(page, first.question).isEnabled(), true);
      await oldButton.evaluate(control => control.click());
      const replied = page.waitForResponse(response => isSend(response.request()));
      responseGate.resolve();
      await replied;
      await oldButton.evaluate(control => control.click());
      put({ ...waiting, blocks: [first, { ...second, answer: '按原方案' }] });
      await chosen.waitFor({ state: 'detached' });
      assert.equal(await choice(page, first.question).isEnabled(), true);

      put({ ...waiting, status: 'done', endedAt: finishedAt, blocks: [{ ...first, answer: '手动输入' }, { ...second, answer: '按原方案' }] });
      put(turn('later', '后一轮问题', { status: 'running', endedAt: null, blocks: [next] }));
      const laterChoice = choice(page, next.question);
      await laterChoice.waitFor();
      await oldButton.evaluate(control => control.click());
      const oldConversationButton = await laterChoice.elementHandle();
      await open(otherId);
      await composer.fill('另一会话的草稿');
      await oldConversationButton.evaluate(control => control.click());
      await Promise.all([page.waitForRequest(isSend), choice(page, otherQuestion.question).press('Enter')]);
      assert.equal(await composer.inputValue(), '另一会话的草稿');
      assert.deepEqual(requests, [
        { id: primaryId, body: { text: '按原方案', questionId: second.questionId } },
        { id: otherId, body: { text: '按原方案', questionId: otherQuestion.questionId } },
      ]);
    } finally {
      responseGate.resolve();
    }
  }, { clarifyButtons: true });
});

test('clarify preserves legacy fill when disabled and retries a failed direct answer without changing the draft', async () => {
  await withChat(async ({ page, put, status, open, requests, onSend, settings }) => {
    const pending = question('toggle-question', '保留哪一种路径？');
    const waiting = turn('toggle', '测试功能开关', { status: 'running', endedAt: null, blocks: [pending] });
    put(waiting);
    status(primaryId, 'awaiting-answer');
    await open(primaryId);
    const composer = page.locator('#input');
    const selected = choice(page, pending.question);
    await composer.fill('旧交互允许替换');
    await selected.click();
    assert.equal(await composer.inputValue(), '按原方案');
    assert.equal(await composer.evaluate(el => el === document.activeElement), true);
    assert.equal(requests.length, 0);

    settings.update({ features: { clarifyButtons: true } });
    await page.locator('.question-hint').filter({ hasText: '直接回答' }).waitFor();
    await composer.fill('应保留的草稿');
    onSend(() => {
      if (requests.length === 1) return { status: 409, json: { error: '此回答暂未被宿主接受' } };
      put({ ...waiting, blocks: [{ ...pending, answer: '按原方案' }] });
      return { json: { turnId: waiting.id } };
    });
    await selected.press('Enter');
    await page.getByRole('alert').filter({ hasText: '此回答暂未被宿主接受' }).waitFor();
    assert.equal(await composer.inputValue(), '应保留的草稿');
    await selected.press('Enter');
    await page.locator('.question-answer').filter({ hasText: '按原方案' }).waitFor();
    assert.equal(await composer.inputValue(), '应保留的草稿');
    assert.deepEqual(requests, Array.from({ length: 2 }, () =>
      ({ id: primaryId, body: { text: '按原方案', questionId: pending.questionId } })));
    const next = question('legacy-again', '关闭后是否恢复填入？');
    put({ ...waiting, blocks: [next] });
    settings.update({ features: { clarifyButtons: false } });
    await page.locator('.question-hint').filter({ hasText: '填入输入框' }).waitFor();
    await choice(page, next.question).press('Enter');
    assert.equal(await composer.inputValue(), '按原方案');
    assert.equal(requests.length, 2);
  });
});
