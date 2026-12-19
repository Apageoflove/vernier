/** Isolated local Chromium exercises the Workbench knowledge controls without any model or outbound access. */
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defaultSettings } from '../../src/chat/store.ts';
import { localChromium } from '../../src/workbench/preview-chromium.ts';
import { requirePlaywrightRoot } from './playwright-root.mjs';

/** Route all HTTP inside this private page to local assets and explicit deterministic receipts. */
async function fixture(t) {
  const { chromium } = await import(pathToFileURL(join(requirePlaywrightRoot(), 'playwright/node_modules/playwright/index.mjs')));
  const executablePath = localChromium();
  assert.ok(executablePath);
  const browser = await chromium.launch({ executablePath, args: ['--disk-cache-dir=' + join(process.env.TEMP, 'capture-browser-cache')] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
  page.setDefaultTimeout(4000);
  const failures = [], requests = [];
  page.on('pageerror', e => failures.push(e.message));
  const conversation = { id: 'mine', project: 'local', origin: 'user', title: '本机会话', lastStatus: 'idle' };
  const other = { ...conversation, id: 'other', title: '另一会话' };
  const status = { mode: 'keyword', vector: 'model-missing', degraded: true, keyword: 'fts5' };
  const proposal = { id: 'one', revision: 1, state: 'pending', title: '项目约定', text: '缓存使用延迟刷新', kind: 'decision',
    reason: '变更后通过检查', source: { projectId: 'local', sessionId: 'mine', turnId: 'alpha', endedAt: '2026-12-01T12:00:00Z', evidenceHash: 'a'.repeat(64) } };
  const doc = { id: 'doc', version: 1, revision: 7, libraryId: 'default', filename: 'memo.txt', format: 'text', active: true,
    indexState: 'original-only', extractText: false, canManage: true };
  const section = { filename: doc.filename, documentId: doc.id, sectionId: 's', version: 1, headingPath: ['缓存策略'],
    startLine: 3, endLine: 5, startOffset: 10, endOffset: 20, sha256: 'b'.repeat(64), match: 'keyword', snippet: '缓存规则' };
  let policy = 'off', fail = true;
  await page.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== 'http://workbench.test') return route.abort();
    const path = url.pathname, send = json => route.fulfill({ json });
    if (path === '/api/chat/bootstrap') return send({ settings: defaultSettings(), conversations: [conversation, other] });
    if (path === '/api/chat/events') return route.fulfill({ contentType: 'text/event-stream', body: '' });
    if (path.startsWith('/api/chat/conversations/')) return send({ conversation: path.endsWith('mine') ? conversation : other, turns: [] });
    if (path === '/api/chat/knowledge') return send({ status, items: [doc], projectId: 'local', bots: [] });
    if (path.startsWith('/api/chat/knowledge/')) {
      const body = request.postDataJSON();
      requests.push(body);
      if (path.endsWith('/capture')) {
        if (body.op === 'policy') policy = body.policy;
        if (body.op === 'accept' && fail) { fail = false; return route.fulfill({ status: 409, json: { error: '写入中断' } }); }
        if (['undo', 'accept'].includes(body.op)) { proposal.state = body.op === 'undo' ? 'undone' : 'archived'; proposal.revision++; }
        return send({ policy, items: policy === 'off' ? [] : [proposal] });
      }
      if (path.endsWith('/search')) return send({ hits: [section], status });
      if (body.op === 'readSection') return send(body.documentId === 'other-doc' ?
        { ...section, filename: 'linked.md', headingPath: ['重试规则'], text: '跨文档章节', related: [] } :
        { ...section, text: body.sectionId === 'next' ? '下一段原文' : '缓存章节原文', related: [
          { relation: 'next', documentId: doc.id, version: 1, sectionId: 'next' },
          { relation: 'reference', documentId: 'other-doc', version: 3, sectionId: 'ref', filename: 'linked.md', headingPath: ['重试规则'] },
        ] });
      if (body.op === 'rebuildText') { doc.extractText = body.extractText; doc.revision++; return send(doc); }
      if (body.op === 'list') return send({ libraries: [], items: [doc] });
      if (body.op === 'import') return send({ document: doc });
    }
    if (path.startsWith('/api/')) return route.fulfill({ status: 404, json: {} });
    return route.fulfill({ path: fileURLToPath(new URL('../../workbench' + (path === '/' ? '/index.html' : path), import.meta.url)) });
  });
  await page.addInitScript(() => localStorage.setItem('zh.v2.current', 'mine'));
  await page.goto('http://workbench.test/#key=fixture');
  await page.waitForFunction(() => window.H?.state.currentId === 'mine');
  await page.locator('#btn-knowledge').click();
  const view = page.locator('#knowledge-view');
  const button = name => view.getByRole('button', { name, exact: true });
  return { page, view, button, failures, requests, status };
}

test('project capture policy, source, interrupted confirmation, undo and session isolation in Chromium', async t => {
  const { page, view, button, requests, failures } = await fixture(t);
  const policy = view.getByRole('combobox', { name: '项目沉淀策略' });
  assert.match(await policy.innerText(), /关闭/);
  await policy.click();
  await page.getByRole('option', { name: '逐条确认' }).click();
  await view.getByText('缓存使用延迟刷新', { exact: true }).click();
  await view.getByText(/变更后通过检查/).waitFor();
  assert.equal(await view.locator('.knowledge-capture summary').evaluate(el => getComputedStyle(el).overflowWrap), 'anywhere');
  await button('确认归档').click();
  await view.getByText(/写入中断/).waitFor();
  await button('重试').click();
  await button('撤回归档').click();
  await view.getByText(/已撤回/).first().waitFor();
  assert.deepEqual(requests.filter(r => r.op === 'undo'), [{ sessionId: 'mine', op: 'undo', id: 'one', revision: 2 }]);
  await button('查看来源回合').click();
  await view.waitFor({ state: 'hidden' });
  await page.evaluate(() => window.H.actions.open('other'));
  await page.locator('#btn-knowledge').click();
  await policy.waitFor();
  assert.equal(await view.getByText('缓存使用延迟刷新').count(), 0);
  assert.deepEqual(failures, []);
});

test('health, exact hits, deep links, adjacent and cross-document navigation are usable at narrow width', async t => {
  const { page, view, button, requests, failures, status } = await fixture(t);
  await view.getByText(/语义模型未就绪.*仅精确定位/).waitFor();
  await view.getByRole('searchbox').fill('缓存规则');
  await button('检索').click();
  await view.getByText(/精确定位.*缓存策略/).waitFor();
  Object.assign(status, { mode: 'hybrid', vector: 'ready', degraded: false });
  await button('检索').click();
  await view.getByText(/本地语义检索.*语义索引可用/).waitFor();
  await button('memo.txt').click();
  await view.getByText('缓存章节原文').waitFor();
  const next = button('下一节');
  await next.click();
  await view.getByText('下一段原文').waitFor();
  await next.press('ArrowRight');
  const linked = button('引用 · linked.md · 重试规则');
  assert.ok(await linked.evaluate(el => el === document.activeElement));
  await linked.press('Enter');
  await view.getByText('跨文档章节').waitFor();
  assert.deepEqual(requests.at(-1), { sessionId: 'mine', op: 'readSection', documentId: 'other-doc', sectionId: 'ref', version: 3 });
  await page.setViewportSize({ width: 400, height: 800 });
  assert.equal(await view.locator('.knowledge-document-detail pre').evaluate(el => getComputedStyle(el).whiteSpace), 'pre-wrap');
  assert.ok(await view.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  assert.deepEqual(failures, []);
});

test('original extraction defaults off and explicit reindex and withdrawal use the displayed revision', async t => {
  const { page, view, button, requests, failures } = await fixture(t);
  const file = { name: 'memo.txt', mimeType: 'text/plain', buffer: Buffer.from('内容') };
  const picker = view.getByLabel('导入原件', { exact: true });
  /** Wait for the post-upload catalog refresh, not an old file row. */
  async function upload() {
    const refreshed = page.waitForResponse(response => response.url().endsWith('/originals') && response.request().postDataJSON().op === 'list');
    await picker.setInputFiles(file);
    await refreshed;
    await button('提取正文').waitFor();
  }
  await upload();
  const imports = requests.filter(body => body.op === 'import');
  assert.equal(imports.length, 1);
  assert.equal(Object.hasOwn(imports[0], 'extractText'), false);
  await view.getByRole('checkbox', { name: '导入原件时允许提取文本正文' }).check();
  await upload();
  assert.equal(requests.filter(b => b.op === 'import').at(-1)?.extractText, true);
  await button('提取正文').click();
  await page.getByRole('dialog').getByRole('button', { name: '允许提取' }).click();
  await button('重建正文').click();
  await button('收回提取').click();
  await button('提取正文').waitFor();
  assert.deepEqual(requests.filter(b => b.op === 'rebuildText').map(b => [b.id, b.expectedRevision, b.extractText]),
    [['doc', 7, true], ['doc', 8, true], ['doc', 9, false]]);
  assert.deepEqual(failures, []);
});
