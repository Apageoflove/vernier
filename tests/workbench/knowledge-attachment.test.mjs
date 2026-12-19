/* Verify the knowledge picker in Chromium with the real send path and controlled local services. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { fauxAssistantMessage, fauxProvider } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { createChatEngine } from '../../src/chat/engine.ts';
import { projectStore } from '../../src/chat/projects.ts';
import { createKnowledgeIntegration } from '../../src/chat/rag-integration.ts';
import { createEventBus, loadSettings, openChatStore } from '../../src/chat/store.ts';
import { localChromium } from '../../src/workbench/preview-chromium.ts';
import { startWorkbench } from '../../src/workbench/server.ts';
import { tmpRoot } from '../helpers/platform.ts';
import { requirePlaywrightRoot } from './playwright-root.mjs';

const first = 'knowledge-a';
const second = 'knowledge-b';
const assistant = 'knowledge-assistant';
const inputName = '消息输入';
const menuName = '附件与发送选项';
const featureName = '附加知识栏目';
const draft = '原始任务\n  只保留我的输入';

/** Let a browser test deliver an earlier request after navigation. */
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

/** Mount the real Workbench with fake knowledge and send endpoints and a real local SSE stream. */
async function withWorkbench(run) {
  const root = mkdtempSync(join(tmpRoot, 'knowledge-ui-'));
  const runtime = join(root, 'runtime');
  const makeConversation = (id, origin) => ({
    id, project: join(root, id), title: id, origin, mode: 'chat', lastStatus: 'idle',
    updatedAt: '2026-12-11T00:00:00.000Z',
  });
  const conversations = [makeConversation(first, 'user'), makeConversation(second, 'user'), makeConversation(assistant, 'assistant:main')];
  mkdirSync(join(runtime, 'chat'), { recursive: true });
  for (const conversation of conversations) mkdirSync(conversation.project);
  const bus = createEventBus();
  const settings = loadSettings(runtime, bus);
  const engine = {
    listConversations: () => conversations,
    getConversation: id => ({ conversation: conversations.find(item => item.id === id), turns: [] }),
    send() { throw new Error('Knowledge UI must never call an actual engine'); },
  };
  const models = { list: () => [], pick() { throw new Error('Knowledge UI must never pick a model'); } };
  const requests = { catalogs: [], previews: [], sends: [] };
  const transport = { preview: null, failSend: false };
  let board, browser;
  try {
    board = await startWorkbench({}, { port: 0, chat: { engine, settings, bus, models, skills: { list: () => [] } } });
    const { chromium } = await import(pathToFileURL(join(requirePlaywrightRoot(), 'playwright/node_modules/playwright/index.mjs')));
    const executablePath = localChromium();
    assert.ok(executablePath, 'Local Chromium is required for knowledge attachment coverage');
    browser = await chromium.launch({ executablePath, args: [`--disk-cache-dir=${join(root, 'cache')}`] });
    const page = await browser.newPage({ viewport: { width: 400, height: 800 } });
    page.setDefaultTimeout(3500);
    const origin = new URL(board.url).origin;
    await page.route('**/*', async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/api/chat/knowledge' && req.method() === 'GET') {
        const id = url.searchParams.get('sessionId');
        requests.catalogs.push(id);
        const libraryIds = id === first ? ['manual', 'invalid', ...Array.from({ length: 8 }, (_, ix) => 'rules-' + ix)] : ['manual'];
        return route.fulfill({ json: {
          projectId: 'project-' + id,
          items: [...libraryIds, 'manual'].map(libraryId => ({ libraryId, filename: '仅管理端可见的文件.md', active: true })),
        } });
      }
      if (url.pathname === '/api/chat/knowledge/attachment' && req.method() === 'POST') {
        const payload = req.postDataJSON();
        requests.previews.push(payload);
        if (transport.preview) await transport.preview(payload);
        if (payload.libraryIds.includes('invalid')) return route.fulfill({ status: 404, json: { error: '栏目已无权限' } });
        return route.fulfill({ json: {
          sessionId: payload.sessionId,
          projectId: 'project-' + payload.sessionId,
          libraryIds: [...payload.libraryIds].sort(),
          files: payload.libraryIds.map(libraryId => ({ libraryId, filename: `${payload.sessionId}.md`, version: 1, authority: 'reference' })),
          truncated: false,
        } });
      }
      if (/^\/api\/chat\/conversations\/[^/]+\/send$/.test(url.pathname) && req.method() === 'POST') {
        requests.sends.push(req.postDataJSON());
        return transport.failSend
          ? route.fulfill({ status: 409, json: { error: '宿主拒绝发送' } })
          : route.fulfill({ json: { turnId: `fixture-${requests.sends.length}` } });
      }
      return route.continue();
    });
    await page.addInitScript(({ first, draft }) => {
      localStorage.setItem('zh.v2.current', first);
      sessionStorage.setItem('zh.v2.draft.' + first, draft);
    }, { first, draft });
    await page.goto(board.url);
    await page.locator('#conn.open').waitFor({ state: 'attached' });
    await page.waitForFunction(text => document.getElementById('input').value === text, draft);
    await run(page, requests, transport, { bus, conversations });
  } finally {
    await browser?.close();
    await board?.close();
    assert.equal(dirname(resolve(root)), resolve(tmpRoot));
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** Open the actual composer popover; the picker stays reachable from its native controls. */
async function showMenu(page) {
  const plus = page.getByRole('button', { name: menuName, exact: true });
  if (!await page.locator('#composer-tools').isVisible()) await plus.press('Enter');
  await page.locator('#composer-tools').waitFor();
  return plus;
}

/** Start editing the attachment for the currently open Coding conversation. */
async function showPicker(page) {
  await showMenu(page);
  await page.getByRole('button', { name: featureName, exact: true }).press('Enter');
  const dialog = page.getByRole('dialog', { name: featureName, exact: true });
  await dialog.waitFor();
  return dialog;
}

/** Preview the chosen library IDs and then stage that exact server-confirmed selection. */
async function applyPicker(dialog) {
  await dialog.getByRole('button', { name: '预览目录', exact: true }).click();
  await dialog.getByRole('button', { name: '用于下一轮', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
}

/** Identify which request failed and preserve the serving layer's error in the test log. */
async function expectStatus(response, status) {
  if (response.status() === status) return;
  assert.equal(response.status(), status, `${response.request().method()} ${response.url()} ${await response.text()}`);
}

test('the served picker previews and sends a real catalog, keeping the draft on a host ACL refusal', async () => {
  const root = mkdtempSync(join(tmpRoot, 'knowledge-ui-live-'));
  const runtime = join(root, 'runtime'), project = join(root, 'project');
  mkdirSync(project);
  const previousVectorRoot = process.env.HARNESS_KNOWLEDGE_VECTOR_ROOT;
  process.env.HARNESS_KNOWLEDGE_VECTOR_ROOT = join(root, 'missing-vector-model');
  const store = openChatStore(runtime), bus = createEventBus(), settings = loadSettings(runtime, bus);
  const knowledge = createKnowledgeIntegration(runtime, store);
  const faux = fauxProvider({ provider: 'fake', api: 'faux', tokensPerSecond: 100000,
    models: [{ id: 'knowledge-ui', contextWindow: 128000, input: ['text'] }] });
  const model = { id: 'fake/knowledge-ui', label: 'Offline knowledge UI', source: 'custom', providerId: 'fake',
    api: 'openai-completions', toolCall: true, reasoning: false, vision: false,
    contextWindow: 128000, maxOutputTokens: 4096, pricing: null };
  const models = {
    list: () => [model], get: () => model, pick: () => model,
    async register(runtimeModel) {
      runtimeModel.registerNativeProvider(faux.provider);
      return runtimeModel.getModel('fake', 'knowledge-ui');
    },
  };
  const engine = createChatEngine({ runtime, store, bus, models, settings: settings.get,
    extensions: [knowledge.extension], selectKnowledgeLibraries: knowledge.selectLibraries });
  let board, browser;
  try {
    const { id: projectId } = projectStore(store.db).insert({ path: project });
    const { id } = engine.createConversation({ project, modelId: model.id });
    const context = { ownerId: 'local-operator', projectId, management: true };
    const { document } = knowledge.service.importDocument(context, {
      libraryId: 'manual', filename: 'repo-manual.md', markdown: '# PRIVATE_TITLE\nPRIVATE_KNOWLEDGE_BODY',
    });
    const modelCalls = [];
    faux.setResponses([transcript => {
      modelCalls.push(structuredClone(transcript));
      return fauxAssistantMessage('目录已核对。');
    }]);
    board = await startWorkbench({}, { port: 0,
      chat: { engine, store, bus, models, settings, knowledge: knowledge.handle, skills: { list: () => [] } } });
    const { chromium } = await import(pathToFileURL(join(requirePlaywrightRoot(), 'playwright/node_modules/playwright/index.mjs')));
    const executablePath = localChromium();
    assert.ok(executablePath, 'Local Chromium is required for the production attachment path');
    browser = await chromium.launch({ executablePath, args: [`--disk-cache-dir=${join(root, 'cache')}`] });
    const page = await browser.newPage();
    page.setDefaultTimeout(6000);
    await page.addInitScript(({ id, draft }) => {
      localStorage.setItem('zh.v2.current', id);
      sessionStorage.setItem('zh.v2.draft.' + id, draft);
    }, { id, draft });
    await page.goto(board.url);
    await page.locator('#conn.open').waitFor({ state: 'attached' });
    const editor = page.getByRole('textbox', { name: inputName });
    await page.waitForFunction(text => document.getElementById('input').value === text, draft);
    await showMenu(page);
    assert.equal(await page.getByRole('button', { name: featureName, exact: true }).count(), 1);
    const catalog = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === '/api/chat/knowledge' && url.searchParams.get('sessionId') === id;
    });
    let dialog = await showPicker(page);
    await expectStatus(await catalog, 200);
    await dialog.getByRole('checkbox', { name: 'manual', exact: true }).check();
    const preview = page.waitForResponse(response => response.url().endsWith('/knowledge/attachment'));
    await dialog.getByRole('button', { name: '预览目录' }).click();
    const previewResponse = await preview;
    await expectStatus(previewResponse, 200);
    assert.deepEqual(await previewResponse.json(), {
      sessionId: id, projectId, libraryIds: ['manual'],
      files: [{ libraryId: 'manual', filename: 'repo-manual.md', version: 1, authority: 'reference' }], truncated: false,
    });
    await dialog.getByText('repo-manual.md', { exact: true }).waitFor();
    await dialog.getByRole('button', { name: '用于下一轮' }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await editor.inputValue(), draft);

    knowledge.service.update(context, document.id, { active: false });
    /** Observe the actual response while the real composer submits the draft. */
    async function sendDraft() {
      const request = page.waitForResponse(response => response.url().endsWith(`/conversations/${id}/send`));
      await editor.press('Enter');
      return request;
    }
    const refused = await sendDraft();
    await expectStatus(refused, 409);
    await page.getByText(/找不到当前会话可用的知识库/).waitFor();
    assert.equal(await editor.inputValue(), draft);
    assert.equal(store.listTurns(id).length, 0);
    assert.equal(faux.state.callCount, 0);
    knowledge.service.update(context, document.id, { active: true });
    dialog = await showPicker(page);
    assert.equal(await dialog.getByRole('checkbox', { name: 'manual', exact: true }).isChecked(), true);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });

    const accepted = await sendDraft();
    await expectStatus(accepted, 200);
    const { turnId } = await accepted.json();
    await page.waitForFunction(turnId => window.H.state.turns.some(turn => turn.id === turnId && turn.status === 'done') &&
      !window.H.running(), turnId);
    const turn = store.getTurn(turnId);
    assert.equal(turn.userText, draft);
    assert.deepEqual(turn.knowledgeLibraryIds, ['manual']);
    assert.equal(modelCalls.length, 1);
    assert.match(JSON.stringify(modelCalls[0].messages), /repo-manual\.md/u);
    assert.doesNotMatch(JSON.stringify(modelCalls[0]), /PRIVATE_TITLE|PRIVATE_KNOWLEDGE_BODY/u);
    dialog = await showPicker(page);
    assert.equal(await dialog.getByRole('checkbox', { name: 'manual', exact: true }).isChecked(), false);
  } finally {
    await browser?.close();
    await board?.close();
    await engine.close();
    await knowledge.service.close();
    store.db.close();
    if (previousVectorRoot === undefined) delete process.env.HARNESS_KNOWLEDGE_VECTOR_ROOT;
    else process.env.HARNESS_KNOWLEDGE_VECTOR_ROOT = previousVectorRoot;
    assert.equal(dirname(resolve(root)), resolve(tmpRoot));
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('only the host preview supplies filenames and failed preview leaves the pending choices and composer intact', async () => {
  await withWorkbench(async (page, requests) => {
    const plus = await showMenu(page);
    const entry = page.getByRole('button', { name: featureName, exact: true });
    assert.equal(await entry.count(), 1, 'the served Workbench activates the picker with the real send adapter');
    const dialog = await showPicker(page);
    const manual = dialog.getByRole('checkbox', { name: 'manual', exact: true });
    await manual.waitFor();
    assert.equal(await manual.count(), 1);
    assert.equal(await dialog.getByText('仅管理端可见的文件.md', { exact: true }).count(), 0);
    const invalid = dialog.getByRole('checkbox', { name: 'invalid', exact: true });
    await invalid.press('Space');
    const preview = dialog.getByRole('button', { name: '预览目录', exact: true });
    const apply = dialog.getByRole('button', { name: '用于下一轮', exact: true });
    await preview.click();
    await dialog.getByText('栏目已无权限', { exact: true }).waitFor();
    assert.equal(await invalid.isChecked(), true);
    assert.equal(await apply.isEnabled(), false);
    await invalid.uncheck();
    await manual.check();
    for (let index = 0; index < 7; index++) await dialog.getByRole('checkbox', { name: `rules-${index}`, exact: true }).check();
    assert.equal(await dialog.getByRole('checkbox', { name: 'rules-7', exact: true }).isEnabled(), false);
    for (let index = 0; index < 7; index++) await dialog.getByRole('checkbox', { name: `rules-${index}`, exact: true }).uncheck();
    await preview.click();
    await dialog.getByText(`${first}.md`, { exact: true }).waitFor();
    assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().width < innerWidth), true);
    await apply.click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await plus.evaluate(el => document.activeElement === el), true);
    assert.equal(await page.getByRole('textbox', { name: inputName }).inputValue(), draft);
    assert.deepEqual(requests.catalogs, [first]);
    assert.deepEqual(requests.previews, [
      { sessionId: first, libraryIds: ['invalid'] }, { sessionId: first, libraryIds: ['manual'] },
    ]);
    assert.deepEqual(requests.sends, []);
  });
});

test('late previews, same-name libraries, project moves and running or non-Coding chats cannot cross scope', async () => {
  await withWorkbench(async (page, requests, transport, { bus, conversations }) => {
    const requested = deferred(), release = deferred();
    transport.preview = async payload => {
      if (payload.sessionId === first) { requested.resolve(); await release.promise; }
    };
    const original = await showPicker(page);
    try {
      await original.getByRole('checkbox', { name: 'manual' }).check();
      await original.getByRole('button', { name: '预览目录' }).click();
      await requested.promise;
      await page.evaluate(id => window.H.actions.open(id), second);
      await original.waitFor({ state: 'hidden' });
      const moved = await showPicker(page);
      await moved.getByRole('checkbox', { name: 'manual' }).check();
      await moved.getByRole('button', { name: '预览目录' }).click();
      await moved.getByText(`${second}.md`, { exact: true }).waitFor();
      const delayed = page.waitForResponse(response => response.url().endsWith('/knowledge/attachment') &&
        response.request().postDataJSON().sessionId === first);
      release.resolve();
      await delayed;
      assert.equal(await moved.getByText(`${first}.md`, { exact: true }).count(), 0);
      await moved.getByRole('button', { name: '用于下一轮' }).click();
      await moved.waitFor({ state: 'hidden' });
      await page.evaluate(id => window.H.actions.open(id), first);
      const back = await showPicker(page);
      assert.equal(await back.getByRole('checkbox', { name: 'manual' }).isChecked(), false);
      await page.keyboard.press('Escape');
      await back.waitFor({ state: 'hidden' });
      await page.evaluate(id => window.H.actions.open(id), second);
      const selected = await showPicker(page);
      assert.equal(await selected.getByRole('checkbox', { name: 'manual' }).isChecked(), true);
      bus.emit({ type: 'conversation', conversation: { ...conversations[1], project: conversations[0].project } });
      await selected.waitFor({ state: 'hidden' });
      const changed = await showPicker(page);
      assert.equal(await changed.getByRole('checkbox', { name: 'manual' }).isChecked(), false);
      bus.emit({ type: 'conversation', conversation: { ...conversations[1], project: conversations[0].project, lastStatus: 'running' } });
      await changed.waitFor({ state: 'hidden' });
      await showMenu(page);
      assert.equal(await page.getByRole('button', { name: featureName }).count(), 0);
      await page.evaluate(id => window.H.actions.open(id), assistant);
      await showMenu(page);
      assert.equal(await page.getByRole('button', { name: featureName }).count(), 0);
      await page.evaluate(() => window.H.actions.newChat());
      await showMenu(page);
      assert.equal(await page.getByRole('button', { name: featureName }).count(), 0);
      assert.deepEqual(requests.catalogs, [first, second, first, second, second]);
    } finally {
      release.resolve();
    }
  });
});

test('the send adapter retains a refused selection, consumes only successful idle sends and preserves explicit empty', async () => {
  await withWorkbench(async (page, requests, transport, { bus, conversations }) => {
    /** Finish a synthetic receipt through the browser's real SSE reducer. */
    function finishTurn() {
      const id = `fixture-${requests.sends.length}`;
      const time = new Date().toISOString();
      bus.emit({ type: 'turn', turn: { id, conversationId: first, userText: requests.sends.at(-1).text,
        status: 'done', blocks: [], startedAt: time, endedAt: time } });
      return page.waitForFunction(id => window.H.state.turns.some(turn => turn.id === id && turn.status === 'done'), id);
    }
    let dialog = await showPicker(page);
    await dialog.getByRole('checkbox', { name: 'manual', exact: true }).check();
    await applyPicker(dialog);
    const editor = page.getByRole('textbox', { name: inputName });
    const send = () => editor.press('Enter');
    transport.failSend = true;
    await send();
    await page.getByText('宿主拒绝发送', { exact: true }).waitFor();
    assert.equal(await editor.inputValue(), draft);
    dialog = await showPicker(page);
    assert.equal(await dialog.getByRole('checkbox', { name: 'manual', exact: true }).isChecked(), true);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    transport.failSend = false;
    bus.emit({ type: 'conversation', conversation: { ...conversations[0], lastStatus: 'running' } });
    await page.waitForFunction(() => window.H.running());
    await send();
    await page.getByText('已发送给运行中的任务', { exact: true }).waitFor();
    assert.equal(await editor.inputValue(), '');
    await finishTurn();
    bus.emit({ type: 'conversation', conversation: { ...conversations[0], lastStatus: 'idle' } });
    await page.waitForFunction(() => !window.H.running());
    dialog = await showPicker(page);
    assert.equal(await dialog.getByRole('checkbox', { name: 'manual', exact: true }).isChecked(), true);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await editor.fill('下一轮');
    const successfulSend = page.waitForResponse(response => response.url().endsWith('/send') && response.ok());
    await send();
    await successfulSend;
    await finishTurn();
    dialog = await showPicker(page);
    assert.equal(await dialog.getByRole('checkbox', { name: 'manual', exact: true }).isChecked(), false);
    await applyPicker(dialog);
    await editor.fill('显式清空');
    const emptySend = page.waitForResponse(response => response.url().endsWith('/send') && response.ok());
    await send();
    await emptySend;
    await finishTurn();
    await editor.fill('未选择');
    const plainSend = page.waitForResponse(response => response.url().endsWith('/send') && response.ok());
    await send();
    await plainSend;
    assert.deepEqual(requests.sends.map(body => [body.text, body.delivery, body.knowledgeLibraryIds]), [
      [draft, undefined, ['manual']], [draft, 'steer', undefined], ['下一轮', undefined, ['manual']],
      ['显式清空', undefined, []], ['未选择', undefined, undefined],
    ]);
  });
});

test('a reserved send cannot be reused, and a late acknowledgement consumes only its original session selection', async () => {
  await withWorkbench(async page => {
    const original = await showPicker(page);
    await original.getByRole('checkbox', { name: 'manual', exact: true }).check();
    await applyPicker(original);
    const before = await page.evaluate(() => {
      const picker = window.H.knowledgeAttachment;
      window.pendingKnowledgeTicket = picker.beginSend();
      return picker.libraryIdsForSend(window.pendingKnowledgeTicket, window.H.current());
    });
    assert.deepEqual(before, ['manual']);
    await assert.rejects(page.evaluate(() => window.H.knowledgeAttachment.beginSend()), /正在随消息发送/);
    await page.evaluate(id => window.H.actions.open(id), second);
    const other = await showPicker(page);
    await other.getByRole('checkbox', { name: 'manual', exact: true }).check();
    await applyPicker(other);
    await assert.rejects(page.evaluate(() => window.H.knowledgeAttachment.libraryIdsForSend(window.pendingKnowledgeTicket, window.H.current())), /会话已变更/);
    await page.evaluate(() => window.H.knowledgeAttachment.finishSend(window.pendingKnowledgeTicket, true));
    const current = await showPicker(page);
    assert.equal(await current.getByRole('checkbox', { name: 'manual', exact: true }).isChecked(), true);
    await current.getByRole('button', { name: '恢复默认', exact: true }).click();
    await current.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => window.H.knowledgeAttachment.beginSend()), undefined);
    await page.evaluate(id => window.H.actions.open(id), first);
    const reopened = await showPicker(page);
    assert.equal(await reopened.getByRole('checkbox', { name: 'manual', exact: true }).isChecked(), false);
  });
});
