import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { createPlugins } from '../../src/plugins/market.ts';
import { startWorkbench } from '../../src/workbench/server.ts';
import { localChromium } from '../../src/workbench/preview-chromium.ts';
import { findPlaywrightRoot } from '../../src/platform.ts';
import { tmpRoot } from '../helpers/platform.ts';

const chat = {
  engine: { listConversations: () => [] }, models: { list: () => [] },
  settings: { get: () => ({ bot: { channels: [] } }) }, skills: { list: async () => [] },
  bus: { since: () => [], subscribe: () => () => {} },
};
const controller = { list: () => [] };
const catalogPath = '/api/chat/plugins/miniapps';
const previewPath = '/miniapps/timezone-guard/dashboard';
const mcpMarketPath = '/api/chat/plugins';

async function openWorkbench(t) {
  const scratch = await mkdtemp(join(tmpRoot, 'miniapp-market-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const plugins = createPlugins(join(scratch, 'runtime'), scratch);
  const workbench = await startWorkbench(controller, { port: 0, chat: { ...chat, plugins } });
  t.after(() => workbench.close());
  const url = new URL(workbench.url);
  const authorization = { Authorization: 'Bearer ' + url.hash.slice('#key='.length) };
  return { url, authorization, request: (path, init) => fetch(new URL(path, url), init) };
}

test('MiniApp listing uses capability auth and exports only reviewed static content', async t => {
  const { url, request, authorization } = await openWorkbench(t);
  assert.equal((await request(catalogPath)).status, 401);
  assert.equal((await request(catalogPath, { headers: { ...authorization, Origin: 'https://example.invalid' } })).status, 403);
  const response = await request(catalogPath, { headers: authorization });
  assert.equal(response.status, 200);
  const [app] = await response.json();
  assert.deepEqual([app.id, app.title, app.category, app.version, app.author],
    ['timezone-guard', 'A/时差保安', 'Productivity', '1.0.3', 'FineCat']);
  assert.match(app.source, /04e2709a3a9722835b217fc37635d5360eb366c8/);
  assert.equal(app.preview, previewPath);
  const mcp = await request(mcpMarketPath, { headers: authorization });
  assert.equal(mcp.status, 200);
  const plugins = await mcp.json();
  assert.ok(plugins.some(plugin => plugin.id === 'github'));
  assert.ok(!plugins.some(plugin => plugin.id === app.id));

  const root = await request('/');
  assert.ok(root.headers.get('content-security-policy').includes(`frame-src ${url.origin}${app.preview};`));
  assert.match((await request('/classic/')).headers.get('content-security-policy'), /frame-src 'none'/);
  const preview = await request(app.preview);
  assert.equal(preview.status, 200);
  const policy = preview.headers.get('content-security-policy');
  assert.match(policy, /sandbox allow-scripts; default-src 'none';/);
  assert.doesNotMatch(policy, /allow-same-origin|unsafe-inline/);
  const sha256 = async response => createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex');
  assert.equal(await sha256(preview), '99a048695b9f6db23eb56b702435aad34d543d0ccad07d2a54dc4a8e05d5304c');
  assert.equal(await sha256(await request(app.icon)), '0fa88a96f55b3602a0a91dc260fd3c4952024daab43c9c7c1fd671fa80b35c4f');
  assert.match(await (await request(app.license)).text(), /Copyright \(c\) 2026 FineCat/);
  assert.equal((await request(app.preview, { method: 'POST' })).status, 405);
  for (const path of ['/miniapps/timezone-guard/miniapp/node/server.mjs', '/miniapps/timezone-guard/.minimax-plugin/plugin.json',
    '/miniapps/timezone-guard/index.html', '/miniapps/unknown/app.js']) {
    assert.equal((await request(path)).status, 404);
  }
});

test('the marketplace previews the unchanged Timezone Guard client with browser isolation', async t => {
  let executablePath;
  let chromium;
  try {
    executablePath = localChromium();
    ({ chromium } = await import(pathToFileURL(join(findPlaywrightRoot(), 'playwright/node_modules/playwright/index.mjs'))));
  } catch (error) {
    return t.skip(error.message);
  }
  const { url } = await openWorkbench(t);
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.route('**/*', route => new URL(route.request().url()).origin === url.origin ? route.continue() : route.abort());
  const artworkRequests = [];
  page.on('request', req => {
    if (new URL(req.url()).pathname.startsWith('/assets/marketplace/')) artworkRequests.push(req.url());
  });
  await page.goto(url.href);
  await page.locator('#btn-plugins').click();
  await page.locator('.market-icon img[src="/miniapps/timezone-guard/icon.png"]').waitFor();
  // A missing brand pack must never leave a blank cell or trigger a network fallback.
  for (const theme of ['light', 'dark']) {
    await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
    const cards = page.locator('.market-card[data-plugin]');
    assert.ok(await cards.count() >= 14);
    // Check the actual catalog, not just the absence of a branded image.
    assert.equal(await page.locator('.market-card[data-plugin="minimax"]').count(), 0);
    for (const card of await cards.all()) {
      const id = await card.getAttribute('data-plugin');
      if (id === 'timezone-guard') continue;
      const icon = card.locator('.market-icon');
      assert.equal(await icon.locator('img').count(), 0, id);
      assert.equal(await icon.locator('svg').isVisible(), true, id);
    }
    assert.deepEqual(artworkRequests, []);
  }
  await page.getByRole('combobox', { name: '插件分类' }).click();
  await page.getByRole('option', { name: 'MiniApps' }).click();
  const card = page.locator('.market-card').filter({ hasText: 'A/时差保安' });
  const summary = card.locator('summary');
  assert.equal(await summary.evaluate(node => getComputedStyle(node, '::before').content), 'none');
  await summary.click();
  await card.getByRole('button', { name: '打开预览' }).click();
  const preview = card.locator('iframe');
  assert.equal(await preview.getAttribute('sandbox'), 'allow-scripts');
  const frame = preview.contentFrame();
  await frame.locator('#target-clock').filter({ hasText: /\d+:\d+:/ }).waitFor();
  assert.match(await frame.locator('#verdict-title').textContent(), /\S/);
  await frame.getByRole('button', { name: '24H' }).click();
  assert.equal(await frame.getByRole('button', { name: '24H' }).getAttribute('aria-pressed'), 'true');
  await frame.getByRole('combobox', { name: '对方城市' }).fill('东京');
  await frame.getByRole('option', { name: /东京/ }).first().click();
  assert.equal(await frame.locator('#target-heading').textContent(), '东京');
  const probe = new URL(catalogPath + '?miniappIsolationProbe', url).href;
  const attempted = [];
  page.on('request', request => { if (request.url() === probe) attempted.push(request.url()); });
  const isolation = await frame.locator('html').evaluate(async (_, endpoint) => {
    const denied = read => { try { read(); return false; } catch { return true; } };
    return [self.origin, denied(() => parent.document), denied(() => localStorage.length),
      typeof window.harnessDesktop, await fetch(endpoint).then(() => false, () => true)];
  }, probe);
  assert.deepEqual(isolation, ['null', true, true, 'undefined', true]);
  assert.deepEqual(attempted, []);
  await card.getByRole('button', { name: '关闭预览' }).click();
  assert.equal(await preview.count(), 0);
});
