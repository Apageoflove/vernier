/* Exercise draft organization through the real Workbench composer in Chromium. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { createEventBus, loadSettings } from '../../src/chat/store.ts';
import { localChromium } from '../../src/workbench/preview-chromium.ts';
import { startWorkbench } from '../../src/workbench/server.ts';
import { tmpRoot } from '../helpers/platform.ts';
import { requirePlaywrightRoot } from './playwright-root.mjs';

const original = '  交付 <b>原始文本</b> 🙂\n\n\t逐字保留这行  \n';
const first = 'prompt-first';
const second = 'prompt-second';
const fileName = 'draft-spec.txt';

/** Start local Workbench HTTP and SSE with saved drafts and no model access. */
async function withWorkbench(run, viewport) {
  const root = mkdtempSync(join(tmpRoot, 'prompt-draft-'));
  const runtime = join(root, 'runtime');
  const project = join(root, 'project');
  const movedProject = join(root, 'moved-project');
  const filePath = join(project, fileName);
  mkdirSync(join(runtime, 'chat'), { recursive: true });
  mkdirSync(project);
  mkdirSync(movedProject);
  writeFileSync(filePath, 'draft attachment');
  const conversations = [first, second].map((id, i) => ({
    id, project, title: `整理验收 ${i + 1}`, mode: 'build', origin: 'user', updatedAt: '2026-12-11T00:00:00.000Z',
  }));
  const bus = createEventBus();
  const settings = loadSettings(runtime, bus);
  const engine = {
    listConversations: () => conversations,
    getConversation: id => ({ conversation: conversations.find(item => item.id === id), turns: [] }),
    send() { throw new Error('Draft organization must never send a turn'); },
  };
  const models = { list: () => [], pick() { throw new Error('Draft organization must never use a model'); } };
  let board, browser;
  try {
    board = await startWorkbench({}, { port: 0, chat: { engine, settings, bus, models, skills: { list: () => [] } } });
    const { chromium } = await import(pathToFileURL(join(requirePlaywrightRoot(), 'playwright/node_modules/playwright/index.mjs')));
    const executablePath = localChromium();
    assert.ok(executablePath, 'Local Chromium is required for prompt-draft coverage');
    browser = await chromium.launch({ executablePath, timeout:8000,
      env:{...process.env,HOME:root,USERPROFILE:root,LOCALAPPDATA:root,APPDATA:root},
      args:['--disable-background-networking','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        `--disk-cache-dir=${join(root, 'cache')}`] });
    const page = await browser.newPage({ viewport });
    page.setDefaultTimeout(3500);
    const origin = new URL(board.url).origin;
    const requests = [];
    await page.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      // An isolated build may be newer than the shared assets concurrently built by the integrator.
      const isolated = process.env.HARNESS_ALIGNMENT_WORKBENCH;
      if (isolated && /^\/(?:workspace|presentation)\.(?:js|css)$/.test(url.pathname)) {
        return route.fulfill({ path: join(isolated, url.pathname.slice(1)) });
      }
      if (url.pathname.startsWith('/api/') && request.method() !== 'GET') requests.push([request.method(), url.pathname]);
      return route.continue();
    });
    await page.addInitScript(({ filePath, first, second, original }) => {
      window.harnessDesktop = { getPathForFile: () => filePath };
      localStorage.setItem('zh.v2.current', first);
      sessionStorage.setItem('zh.v2.draft.' + first, original);
      sessionStorage.setItem('zh.v2.draft.' + second, original);
    }, { filePath, first, second, original });
    await page.goto(board.url);
    await page.locator('#conn.open').waitFor({ state: 'attached' });
    await page.waitForFunction(text => document.getElementById('input').value === text, original);
    await run(page, requests, { bus, conversations, movedProject });
  } finally {
    await browser?.close();
    await board?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

test('the composer previews and applies only explicitly included additions, then undoes the exact edit', async () => {
  await withWorkbench(async (page, requests) => {
    const input = page.getByRole('textbox', { name: '消息输入', exact: true });
    const open = page.getByRole('button', { name: '整理任务描述', exact: true });
    const undo = page.getByRole('button', { name: '撤销整理', exact: true });
    // At 400px the two inline routing controls take priority. The organizer and
    // undo remain keyboard accessible through the native overflow popover.
    const tools = page.locator('#btn-composer-tools');
    await tools.press('Enter');
    assert.equal(await open.count(), 1, 'the composer exposes a native organizer button');
    assert.equal(await undo.count(), 0);
    await page.keyboard.press('Escape');
    const attachmentPreview = page.waitForResponse(response => new URL(response.url()).pathname === '/api/chat/skills/route-preview' &&
      response.request().postDataJSON()?.attachments?.some(path => path.endsWith(fileName)));
    await page.locator('#file-input').setInputFiles({ name: fileName, mimeType: 'text/plain', buffer: Buffer.from('draft attachment') });
    const attachment = page.locator('#attachments').getByText(fileName, { exact: true });
    await attachment.waitFor();
    await attachment.evaluate(el => { window.originalAttachment = el; });
    await attachmentPreview;
    const existingRequests = [...requests];
    assert.equal(await input.inputValue(), original);

    await tools.press('Enter');
    await open.press('Enter');
    const dialog = page.getByRole('dialog', { name: '整理任务描述', exact: true });
    const limit = dialog.getByRole('textbox', { name: '边界', exact: true });
    assert.equal(await limit.evaluate(el => el === document.activeElement), true);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await tools.evaluate(el => el === document.activeElement), true);

    await tools.press('Enter');
    await open.press('Enter');
    await dialog.getByRole('button',{name:'预览',exact:true}).click();
    assert.match(await dialog.getByRole('status').textContent(),/填写边界/);
    await limit.fill('只改现有模块，离线验证。');
    assert.equal(await dialog.getByRole('status').textContent(),'');
    const criteria = dialog.getByRole('textbox', { name: '验收标准', exact: true });
    const example = dialog.getByText('切换会话后保留草稿', { exact: true });
    const hint = dialog.getByText('查看验收写法', { exact: true });
    assert.equal(await example.isVisible(), false);
    await hint.press('Enter');
    await example.waitFor();
    assert.equal(await criteria.inputValue(), '');
    assert.equal(await input.inputValue(), original);
    await hint.press('Space');
    assert.equal(await example.isVisible(), false);
    await criteria.fill('运行指定用例，输出通过数。');
    const assumption = dialog.getByRole('textbox', { name: '假设内容', exact: true });
    await assumption.fill('沿用现有标签名称');
    await assumption.press('Enter');
    await assumption.fill('另外重做界面');
    await dialog.getByRole('button', { name: '添加假设' }).click();
    const chosen = dialog.getByRole('checkbox', { name: '沿用现有标签名称' });
    assert.ok(await dialog.getByRole('checkbox',{name:'另外重做界面'}).evaluate(el=>document.activeElement===el));
    assert.equal(await chosen.isChecked(), false);
    await chosen.press('Space');
    assert.equal(await dialog.getByRole('checkbox', { name: '另外重做界面' }).isChecked(), false);

    const previewButton = dialog.getByRole('button', { name: '预览', exact: true });
    const preview = dialog.getByRole('textbox', { name: '草稿预览', exact: true });
    const apply = dialog.getByRole('button', { name: '应用到草稿', exact: true });
    assert.equal(await apply.isEnabled(), false);
    await previewButton.click();
    assert.equal(await preview.inputValue(), `${original}\n\n边界\n只改现有模块，离线验证。\n\n验收标准\n运行指定用例，输出通过数。\n\n假设\n- 沿用现有标签名称`);
    assert.equal(await preview.evaluate(el => el.readOnly), true);
    assert.equal(await input.inputValue(), original);
    await criteria.fill('运行指定用例，显示通过数与失败数。');
    assert.equal(await apply.isEnabled(), false, 'editing the additions invalidates an earlier preview');
    await previewButton.click();
    const expected = `${original}\n\n边界\n只改现有模块，离线验证。\n\n验收标准\n运行指定用例，显示通过数与失败数。\n\n假设\n- 沿用现有标签名称`;
    assert.equal(await preview.inputValue(), expected);
    assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().width < innerWidth), true);

    await apply.click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await input.inputValue(), expected);
    assert.equal(await input.evaluate(el => el === document.activeElement), true);
    assert.equal(await attachment.evaluate(el => el === window.originalAttachment), true);
    await tools.press('Enter');
    await page.locator('#ctx-ring').dispatchEvent('mouseenter');
    assert.equal(await page.locator('#composer-tools:popover-open').count(),1,'passive context preview must not close the active menu');
    await undo.press('Enter');
    assert.equal(await input.inputValue(), original);
    assert.equal(await attachment.evaluate(el => el === window.originalAttachment), true);
    assert.equal(await undo.count(), 0);
    await tools.press('Enter');
    assert.equal(await open.count(), 1);
    assert.equal(await undo.count(), 0);
    await page.keyboard.press('Escape');
    assert.deepEqual(requests, existingRequests, 'preview, apply, and undo add no requests to the existing composer traffic');
  }, { width: 400, height: 800 });
});

/** Open the organizer and produce a preview from a single annotated boundary. */
async function previewBoundary(page, text) {
  await page.getByRole('button', { name: '整理任务描述', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '整理任务描述', exact: true });
  await dialog.getByRole('textbox', { name: '边界', exact: true }).fill(text);
  await dialog.getByRole('button', { name: '预览', exact: true }).click();
  const apply = dialog.getByRole('button', { name: '应用到草稿', exact: true });
  assert.equal(await apply.isEnabled(), true);
  return { dialog, apply };
}

test('preview and undo never overwrite a later edit of the same draft', async () => {
  await withWorkbench(async page => {
    const input = page.getByRole('textbox', { name: '消息输入', exact: true });
    const undo = page.getByRole('button', { name: '撤销整理', exact: true });
    const edited = '预览期间写入的新稿\n  ';
    let { dialog, apply } = await previewBoundary(page, '原稿的边界');
    await page.evaluate(text => window.H.composer.setText(text), edited);
    if (await apply.isEnabled()) await apply.click();
    await dialog.getByText('草稿或会话已变更，请重新打开整理。', { exact: true }).waitFor();
    assert.equal(await apply.isEnabled(), false);
    assert.equal(await input.inputValue(), edited);
    await dialog.getByRole('button', { name: '取消', exact: true }).click();

    ({ dialog, apply } = await previewBoundary(page, '新稿的边界'));
    await apply.click();
    const applied = `${edited}\n\n边界\n新稿的边界`;
    assert.equal(await input.inputValue(), applied);
    await undo.waitFor();
    await input.fill('应用后手工修改的草稿');
    await undo.waitFor({ state: 'hidden' });
    assert.equal(await input.inputValue(), '应用后手工修改的草稿');
    await input.fill(applied);
    assert.equal(await undo.count(), 0, 'retyping identical content cannot resurrect a superseded undo');
    assert.equal(await input.inputValue(), applied);
  });
});

test('draft organization scopes identical text to its conversation and observes project changes before applying', async () => {
  await withWorkbench(async (page, _requests, { bus, conversations, movedProject }) => {
    const input = page.getByRole('textbox', { name: '消息输入', exact: true });
    const undo = page.getByRole('button', { name: '撤销整理', exact: true });
    let { dialog, apply } = await previewBoundary(page, '第一会话的边界');
    await page.evaluate(id => window.H.actions.open(id), second);
    await dialog.getByText('草稿或会话已变更，请重新打开整理。', { exact: true }).waitFor();
    assert.equal(await apply.isEnabled(), false);
    assert.equal(await input.inputValue(), original);
    await dialog.getByRole('button', { name: '取消', exact: true }).click();

    ({ dialog, apply } = await previewBoundary(page, '第二会话的边界'));
    await apply.click();
    const applied = `${original}\n\n边界\n第二会话的边界`;
    assert.equal(await input.inputValue(), applied);
    await undo.waitFor();
    await page.evaluate(({ id, text }) => {
      sessionStorage.setItem('zh.v2.draft.' + id, text);
      return window.H.actions.open(id);
    }, { id: first, text: applied });
    await undo.waitFor({ state: 'hidden' });
    assert.equal(await input.inputValue(), applied);

    ({ dialog, apply } = await previewBoundary(page, '旧项目的边界'));
    bus.emit({ type: 'conversation', conversation: { ...conversations[0], project: movedProject } });
    await page.waitForFunction(project => window.H.project() === project, movedProject);
    await dialog.getByText('草稿或会话已变更，请重新打开整理。', { exact: true }).waitFor();
    assert.equal(await apply.isEnabled(), false);
    assert.equal(await input.inputValue(), applied);
  });
});

test('starting another unsent chat invalidates an open preview even when the new draft reloads the same text', async () => {
  await withWorkbench(async page => {
    const input = page.getByRole('textbox', { name: '消息输入', exact: true });
    await page.evaluate(text => {
      window.H.actions.newChat();
      window.H.composer.setText(text);
    }, original);
    const { dialog, apply } = await previewBoundary(page, '只适用于重开前的草稿');
    await page.evaluate(() => window.H.actions.newChat());
    await dialog.getByText('草稿或会话已变更，请重新打开整理。', { exact: true }).waitFor();
    assert.equal(await apply.isEnabled(), false);
    assert.equal(await input.inputValue(), original);
  });
});
