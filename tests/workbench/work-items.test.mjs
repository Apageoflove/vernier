/** Drive project items through the Workbench entry point and the real chat stack. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { createChatStack } from '../../src/chat/index.ts';
import { createWorkItems } from '../../src/chat/work-items.ts';
import { createWorkItemsHttp } from '../../src/chat/work-items-http.ts';
import { createWorkItemCheckService } from '../../src/chat/work-item-check-service.ts';
import { workItemNodePlan } from '../../src/chat/work-item-check-node.ts';
import { localChromium } from '../../src/workbench/preview-chromium.ts';
import { startWorkbench } from '../../src/workbench/server.ts';
import { tmpRoot } from '../helpers/platform.ts';
import { requirePlaywrightRoot } from './playwright-root.mjs';

const stamp = '2026-12-11T00:00:00.000Z';
const button = (parent, name) => parent.getByRole('button', { name, exact: true });

/** Start the dashboard with isolated projects and persisted proof, without calling a model. */
async function withItems(run, { renderer = true, checks = false } = {}) {
  const temp = realpathSync(tmpRoot);
  const scratch = mkdtempSync(join(temp, 'bunny-workbench-'));
  const runtime = join(scratch, 'runtime');
  const originalFetch = globalThis.fetch;
  let chat, board, browser;
  // Only the fixture server may receive requests, including during catalog startup.
  globalThis.fetch = (input, init) => {
    if (!board || new URL(input instanceof Request ? input.url : input).origin !== new URL(board.url).origin) {
      return Promise.reject(new Error('Network requests are limited to the Workbench fixture'));
    }
    return originalFetch(input, init);
  };
  try {
    const alphaRoot = join(scratch, '当前项目');
    const native = checks && process.platform === 'win32' && Boolean(process.env.HARNESS_WINDOWS_MXC_EXE);
    if (checks) {
      mkdirSync(alphaRoot);
      mkdirSync(runtime);
      writeFileSync(join(alphaRoot, 'check.test.mjs'),
        'import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("observed check", () => assert.equal(1, 1));\n');
    }
    if (native) {
      writeFileSync(join(runtime, 'work-item-check-policy.json'),
        JSON.stringify({ projects: [{ root: alphaRoot, tests: ['check.test.mjs'] }] }));
    }
    chat = await createChatStack(runtime);
    const { projects, store } = chat;
    /** Register a project when requested and give it a sidebar conversation backed by the same database. */
    function makeProject(name, register = true) {
      const path = join(scratch, name);
      mkdirSync(path, { recursive: true });
      const project = register ? projects.add({ path, name }) : { path, name };
      const conversation = {
        id: randomUUID(), title: `${name}会话`, project: path, mode: 'chat', modelId: null, permission: 'ask',
        thinking: 'medium', pinned: false, archived: false, origin: 'user', createdAt: stamp, updatedAt: stamp,
        lastStatus: 'idle', unread: false,
      };
      store.saveConversation(conversation);
      return { ...project, conversation };
    }
    const alpha = makeProject('当前项目');
    const beta = makeProject('另一个项目');
    const unregistered = makeProject('未登记目录', false);
    const restricted = makeProject('受保护项目');
    chat.settings.update({ protectedRoots: [restricted.path] });
    if (checks && !native) {
      // Non-Windows browser runs exercise the same API and evidence store with a trusted fixture observation.
      const canAccessProject = project => projects.check(project.path).ok;
      const items = createWorkItems({ db: store.db, canAccessProject });
      const service = createWorkItemCheckService({ db: store.db, canAccessProject, runtimeRoot: runtime,
        protectionFiles: [], outputDirectories: [],
        environment: { platform: process.platform, arch: process.arch, nodeVersion: process.versions.node },
        checker: async () => ({ exitCode: 0, observation: { kind: 'node-test', passed: 1, failed: 0 } }) });
      chat.workItems = createWorkItemsHttp({ store, canAccessProject, readCheckRun: service.readCheckRun,
        listCheckRuns: service.listCheckRuns, runCheck: scope => service.runCheck(scope, workItemNodePlan('check.test.mjs')),
        configuredChecks: (projectId, itemId) => (items.get({ projectId, itemId })?.tasks ?? [])
          .filter(task => task.kind === 'check' && task.originalText === 'check.test.mjs').map(task => task.id) });
    }
    const proof = {
      id: randomUUID(), conversationId: alpha.conversation.id, userText: '已运行本地检查',
      modelId: null, attachments: [], blocks: [], usage: null, status: 'done', undone: false,
      startedAt: stamp, endedAt: stamp,
      verification: { state: 'none', checks: [{ toolId: 'fixture-check', command: 'fixture', exitCode: 0 }] },
    };
    store.saveTurn(proof);
    board = await startWorkbench({}, { port: 0, chat });
    if (!renderer) return await run({ entry: new URL(board.url), alpha, beta, restricted });
    const tools = requirePlaywrightRoot();
    const { chromium } = await import(pathToFileURL(join(tools, 'playwright/node_modules/playwright/index.mjs')));
    browser = await chromium.launch({ executablePath: localChromium() });
    const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
    page.setDefaultTimeout(5000);
    const entry = new URL(board.url);
    const capability = new URLSearchParams(entry.hash.slice(1)).get('key');
    const requests = [];
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    let override;
    await page.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== entry.origin) return route.abort();
      if (!url.pathname.startsWith('/api/chat/work-items/')) return route.continue();
      const headers = request.headers();
      const method = request.method();
      assert.ok(headers.authorization === `Bearer ${capability}`, 'The item view must use the existing session capability');
      if (method === 'POST') assert.equal(headers.origin, entry.origin);
      const input = { path: url.pathname, method, body: request.postDataJSON() };
      requests.push(input);
      const injected = await override?.(input);
      if (injected) return route.fulfill(injected);
      return route.continue();
    });

    /** Navigate through the actual chat sidebar, then through the existing control center. */
    async function openProject(project) {
      await page.getByText(project.conversation.title, { exact: true }).first().click();
      await page.waitForFunction(id => localStorage.getItem('zh.v2.current') === id, project.conversation.id);
      await page.locator('#chat > .loading').waitFor({ state: 'detached' });
      await page.locator('#btn-control-center').click();
      await button(page.locator('#automation-view'), '项目事项').click();
      const dialog = page.getByRole('dialog', { name: '项目事项' });
      await dialog.waitFor();
      return dialog;
    }
    await page.goto(board.url);
    await page.locator('#conn.open').waitFor();
    await run({ page, alpha, beta, unregistered, proof, requests, openProject,
      intercept: value => { override = value; } });
    assert.deepEqual(pageErrors, []);
  } finally {
    try {
      try { await browser?.close(); }
      finally {
        try { await board?.close(); }
        finally { await chat?.close(); }
      }
    } finally {
      globalThis.fetch = originalFetch;
      chat?.store.db.close();
      assert.equal(dirname(realpathSync(scratch)), temp);
      rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
    }
  }
}

test('real chat stack lists registered projects and denies protected projects or unauthorized item reads', async () => {
  await withItems(async ({ entry, alpha, beta, restricted }) => {
    const base = entry.origin + '/api/chat/work-items/';
    const authorization = 'Bearer ' + new URLSearchParams(entry.hash.slice(1)).get('key');
    const missing = await fetch(base + alpha.id);
    assert.equal(missing.status, 401);
    await missing.body?.cancel();
    const foreign = await fetch(base + alpha.id, { headers: { authorization, origin: 'https://example.invalid' } });
    assert.equal(foreign.status, 403);
    assert.match((await foreign.json()).error, /foreign Origin/);
    for (const project of [alpha, beta]) {
      const listed = await fetch(base + project.id, { headers: { authorization, origin: entry.origin } });
      assert.equal(listed.status, 200);
      assert.deepEqual(await listed.json(), { items: [] });
    }
    for (const id of [restricted.id, 'unregistered']) {
      const denied = await fetch(base + id, { headers: { authorization } });
      assert.equal(denied.status, 403);
      await denied.body?.cancel();
    }
  }, { renderer: false });
});

/** Fill one task and its explicit check while keeping association visible in the editor. */
async function fillTask(dialog, title, finish, check) {
  const row = dialog.getByRole('group', { name: '原任务 1', exact: true });
  await row.getByLabel('任务原话', { exact: true }).fill(title);
  await row.getByLabel('完成条件', { exact: true }).fill(finish);
  await button(row, '添加对应检查').click();
  await row.getByLabel('检查原话', { exact: true }).fill(check);
  await row.getByLabel('检查完成条件', { exact: true }).fill('实际结果通过');
}

/** Run the configured host test and accept the resulting scope-bound receipt. */
async function acceptTask(dialog, text) {
  const task = dialog.getByRole('article').filter({ hasText: text });
  await button(task, '运行宿主检查').click();
  try {
    await task.getByText(/宿主运行 .* · 通过/).waitFor();
  } catch (error) {
    throw new Error(`${error.message}\n宿主检查状态\n${await dialog.ariaSnapshot()}`, { cause: error });
  }
  await button(task, '登记验收').click();
  try {
    const sources = dialog.getByRole('combobox', { name: '宿主检查运行', exact: true });
    await sources.selectOption({ index: 1 });
  } catch (error) {
    throw new Error(`${error.message}\n验收表单状态\n${await dialog.ariaSnapshot()}`, { cause: error });
  }
  await button(dialog, '确认登记验收').click();
  await task.getByText('已验收（宿主证据）', { exact: true }).waitFor();
}

test('operator previews and confirms create, revise, close and archive around per-task evidence', async () => {
  await withItems(async ({ alpha, requests, openProject, intercept }) => {
    let failList = true;
    intercept(({ path, method }) => {
      if (failList && method === 'GET' && path.endsWith(alpha.id)) {
        failList = false;
        return { status: 503, json: { error: '临时无法读取' } };
      }
    });
    const dialog = await openProject(alpha);
    await dialog.getByText(/临时无法读取/).waitFor();
    await button(dialog, '重试加载').click();
    await dialog.getByText('当前项目没有事项', { exact: true }).waitFor();
    await button(dialog, '新建事项').click();
    await dialog.getByLabel('事项标题', { exact: true }).fill('验收本地改动');
    await fillTask(dialog, '核对原始答案', '答案与要求一致', 'check.test.mjs');
    await button(dialog, '预览变更').click();
    await dialog.getByRole('heading', { name: '预览新建' }).waitFor();
    assert.equal(requests.filter(request => request.path.endsWith('/approve')).length, 0);
    await button(dialog, '返回编辑').click();
    assert.equal(await dialog.getByLabel('事项标题', { exact: true }).inputValue(), '验收本地改动');
    await button(dialog, '预览变更').click();
    await button(dialog, '确认新建').click();
    await dialog.getByRole('heading', { name: '验收本地改动' }).waitFor();
    assert.equal(await button(dialog, '关闭事项').isDisabled(), true);

    await button(dialog, '修订事项').click();
    await dialog.getByLabel('事项标题', { exact: true }).fill('验收两项改动');
    await button(dialog, '添加原任务').click();
    await fillTask(dialog, '运行第二项回归', '回归退出码为零', 'check.test.mjs');
    await button(dialog, '预览变更').click();
    await dialog.getByRole('heading', { name: '预览修订' }).waitFor();
    await button(dialog, '确认修订').click();
    await dialog.getByRole('heading', { name: '验收两项改动' }).waitFor();

    await acceptTask(dialog, '核对原始答案');
    assert.equal(await button(dialog, '关闭事项').isDisabled(), true);
    await acceptTask(dialog, '运行第二项回归');
    const checkPosts = requests.filter(request => request.path.endsWith('/run'));
    assert.equal(checkPosts.length, 2);
    assert.deepEqual(checkPosts.map(request => Object.keys(request.body)), [['expectedRevision'], ['expectedRevision']]);
    await button(dialog, '关闭事项').click();
    await dialog.getByRole('heading', { name: '预览关闭' }).waitFor();
    await button(dialog, '确认关闭').click();
    await dialog.getByText('已关闭', { exact: true }).waitFor();
    await button(dialog, '归档事项').click();
    await dialog.getByRole('heading', { name: '预览归档' }).waitFor();
    await button(dialog, '确认归档').click();
    await dialog.getByText('当前项目没有事项', { exact: true }).waitFor();
    await dialog.getByText('已归档（1）', { exact: true }).click();
    await button(dialog, '验收两项改动').click();
    await dialog.getByText('已归档', { exact: true }).waitFor();
    assert.equal(requests.filter(request => request.path.endsWith('/approve')).length, 4);
  }, { checks: true });
});

test('switching projects discards late results and an unregistered project makes no item requests', async () => {
  await withItems(async ({ page, alpha, beta, unregistered, requests, openProject, intercept }) => {
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    intercept(async ({ path, method }) => {
      if (path.endsWith(alpha.id) && method === 'GET') {
        started.resolve();
        await release.promise;
        return { status: 200, json: { items: [{ id: 'old', title: '其他项目迟到结果', status: 'open' }] } };
      }
    });
    try {
      const dialog = await openProject(alpha);
      await started.promise;
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      await openProject(beta);
      await dialog.getByText('另一个项目', { exact: true }).waitFor();
      await dialog.getByText('当前项目没有事项', { exact: true }).waitFor();
      const response = page.waitForResponse(result => new URL(result.url()).pathname.endsWith(alpha.id));
      release.resolve();
      await response;
      assert.equal(await dialog.getByText('其他项目迟到结果', { exact: true }).count(), 0);
      await page.keyboard.press('Escape');
      const before = requests.length;
      await openProject(unregistered);
      await dialog.getByText('请先选择一个已登记的项目。', { exact: true }).waitFor();
      assert.equal(requests.length, before);
    } finally {
      release.resolve();
    }
  });
});
