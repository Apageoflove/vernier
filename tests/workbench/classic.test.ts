/** Exercise the strict-mode page in Chromium against a scripted API, served under /classic/. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { extname, join } from 'node:path';
import { test } from 'node:test';
import { browserRuntime } from '../helpers/browser-runtime.ts';
import { windowsOnly } from '../helpers/platform.ts';

const { chromium, executablePath }: { chromium: typeof import('playwright').chromium; executablePath?: string } = windowsOnly
  ? { chromium: undefined as never, executablePath: undefined }
  : await browserRuntime();

const classic = join(import.meta.dirname, '..', '..', 'workbench', 'classic');
const types: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

/** Serve classic assets plus the shared resources exposed by the workbench. */
async function serveClassic() {
  const server = createServer(async (request, response) => {
    const path = new URL(String(request.url), 'http://x').pathname;
    const shared = ['/select.css', '/select.js', '/tokens.css', '/assets/brand-mark.svg'].includes(path);
    const name = shared ? path.slice(1) : path === '/classic/' ? 'index.html' : path.startsWith('/classic/') ? path.slice(9) : '';
    if (!shared && !/^[\w.-]+$/.test(name)) { response.writeHead(404); response.end(); return; }
    try { const body = await readFile(join(classic, shared ? '..' : '.', name)); response.writeHead(200, { 'content-type': types[extname(name)] ?? 'application/octet-stream' }); response.end(body); }
    catch { response.writeHead(404); response.end(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { origin: 'http://127.0.0.1:' + (server.address() as AddressInfo).port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

test('classic page works under /classic/, surfaces form errors, and offers rework, reconcile and stale receipts', { timeout: 20_000, skip: windowsOnly }, async () => {
  const site = await serveClassic();
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    page.setDefaultTimeout(3000);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const missing: string[] = [];
    page.on('response', (response) => { if (response.status() === 404 && !response.url().includes('/api/')) missing.push(response.url()); });
    const detail = { id: 'job', kind: 'large', stage: 'attention', started: true, hadRed: true, project: 'E:/demo', files: ['a.mjs'], cases: ['a.test.mjs'],
      prompt: '修复', steps: [], processTurns: [], output: '', spec: '规格', specHash: 'a'.repeat(64), receipt: null as unknown, error: '当前版本未通过 a.test.mjs', stale: false };
    const posted: Array<{ path: string; body: unknown }> = [];
    let created: unknown;
    await page.route('**/api/chat/bootstrap', (route) => route.fulfill({ json: { models: [{ id: 'auto/deepseek-v4.1-flash', label: 'DeepSeek Flash' }, { id: 'zhipu/glm', label: 'GLM' }] } }));
    await page.route('**/api/tasks', (route) => route.request().method() === 'POST'
      ? (created = route.request().postDataJSON(), route.fulfill({ status: 400, json: { error: '项目不存在' } }))
      : route.fulfill({ json: { tasks: [detail] } }));
    await page.route('**/api/tasks/job', (route) => route.fulfill({ json: detail }));
    await page.route(/\/api\/tasks\/job\/(rework|reconcile)$/, (route) => {
      posted.push({ path: new URL(route.request().url()).pathname, body: route.request().postDataJSON() });
      return route.fulfill({ json: detail });
    });
    await page.route('**/api/folders', (route) => route.fulfill({ status: 403, json: { error: '无权浏览该目录' } }));
    await page.goto(site.origin + '/classic/#key=fixture');
    await page.locator('#task-list button').click();
    await page.locator('#rework-button:enabled').waitFor();
    await page.locator('#reconcile-button:enabled').click();
    await page.locator('#rework-button').click();
    await page.locator('#rework-note-input').fill('请处理边界值');
    await page.locator('#rework-submit').click();
    for (let n = 0; n < 50 && posted.length < 2; n++) await page.waitForTimeout(20);
    assert.deepEqual(posted, [{ path: '/api/tasks/job/reconcile', body: {} }, { path: '/api/tasks/job/rework', body: { note: '请处理边界值' } }]);
    assert.equal(await page.locator('#stale-badge').isHidden(), true);
    detail.stale = true; detail.stage = 'finished';
    await page.locator('#refresh-button').click();
    await page.getByText('回执已过期（文件已变动）').waitFor();

    assert.deepEqual(await page.locator('#model-input option').evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value)), ['', 'opendesign/deepseek-v4.1-flash', 'auto/deepseek-v4.1-flash', 'zhipu/glm']);

    await page.locator('#new-task-button').click();
    await page.locator('#close-inspector').click();
    await page.locator('#project-input').evaluate((input) => { (input as HTMLInputElement).value = 'relative/bad'; });
    await page.locator('#prompt-input').fill('看看');
    await page.locator('#prompt-input').press('Control+Enter');
    await page.locator('#form-status').filter({ hasText: /绝对路径/ }).waitFor();
    assert.equal(await page.locator('.inspector').isVisible(), true);

    await page.locator('#project-input').fill('E:/demo');
    const kind = page.getByRole('combobox', { name: '任务类型' });
    await page.locator('label[for=kind-input]').click();
    assert.equal(await kind.evaluate(button => button === document.activeElement), true);
    assert.equal(await page.locator('#kind-input').evaluate(select => select.matches(':open')), false);
    await kind.press('End');
    await page.keyboard.press('Escape');
    assert.equal(await kind.getAttribute('aria-expanded'), 'false');
    assert.equal(await kind.evaluate(button => button === document.activeElement), true);
    assert.equal(await page.locator('#kind-input').inputValue(), 'read');
    await kind.press('End');
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('#strict-options').isVisible(), true);
    await page.locator('#kind-input').selectOption('read');
    assert.equal(await kind.innerText(), '只读分析');
    await page.getByRole('combobox', { name: '使用模型' }).click();
    await page.getByRole('option', { name: 'DeepSeek Flash', exact: true }).click();
    assert.equal(await page.locator('#model-input').inputValue(), 'auto/deepseek-v4.1-flash');
    await page.locator('#model-input').selectOption('zhipu/glm');
    await page.locator('#prompt-input').press('Control+Enter');
    await page.locator('#form-status').filter({ hasText: '项目不存在' }).waitFor();
    assert.equal((created as { modelId?: string }).modelId, 'zhipu/glm');
    assert.notEqual(await page.locator('#connection-status').innerText(), '连接失败');

    await page.locator('#folder-picker').click();
    await page.locator('#folder-error').filter({ hasText: '无权浏览该目录' }).waitFor();
    assert.deepEqual(missing, []);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await site.close(); }
});
