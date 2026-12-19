/** Verify toast placement and interaction in the real workbench with all requests intercepted. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { test } from 'node:test';
import { defaultSettings } from '../../src/chat/store.ts';
import { browserRuntime } from '../helpers/browser-runtime.ts';

const origin = 'http://127.0.0.1:40210';
const root = join(import.meta.dirname, '../../workbench');
const mime = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.svg': 'image/svg+xml' };
const message = '本机环境暂时无法连接，详情\n' + 'offline'.repeat(240);

/** Serve only local workbench assets and in-memory responses, without a running backend. */
async function serve(route) {
  const url = new URL(route.request().url());
  if (url.origin !== origin) return route.abort();
  if (url.pathname === '/api/chat/bootstrap') {
    return route.fulfill({ json: { version: 'fixture', settings: defaultSettings(), models: [], conversations: [] } });
  }
  if (url.pathname === '/api/chat/events') return route.fulfill({ contentType: 'text/event-stream', body: ': ready\n\n' });
  if (url.pathname.startsWith('/api/')) return route.fulfill({ json: {} });
  const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  if (!/^[\w./-]+$/.test(name) || name.includes('..')) return route.abort();
  return route.fulfill({ body: await readFile(join(root, name)), contentType: mime[extname(name)] ?? 'application/octet-stream' });
}

/** Check the visible stack against the actual chat bounds and hit-test the adjacent controls. */
async function checkPlacement(page) {
  const layout = await page.evaluate(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const bounds = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
    const overflow = [...document.querySelectorAll('html, #toasts, .toast, .toast-text')].filter(el => el.scrollWidth > el.clientWidth);
    return { stack: bounds('#toasts'), chat: bounds('#chat-scroll'), header: bounds('.topbar'),
      editor: bounds('#composer'), overflow: overflow.map(el => el.id || el.className), viewport: innerWidth };
  });
  const { stack, chat, header, editor, viewport, overflow } = layout;
  assert.ok(stack.bottom <= editor.top && stack.bottom <= chat.bottom, JSON.stringify(layout));
  assert.ok(stack.top >= header.bottom && stack.top - chat.top <= 16, JSON.stringify(layout));
  assert.ok(stack.left >= chat.left && stack.right <= Math.min(chat.right, viewport) && chat.right - stack.right <= 20, JSON.stringify(layout));
  assert.ok(stack.height > 0 && stack.width > 0);
  assert.deepEqual(overflow, []);
  for (const id of ['automation-tab', 'btn-composer-tools', 'btn-send']) {
    await page.locator('#' + id).click({ trial: true });
  }
  return editor.height;
}

/** Collect console and script failures for each isolated page, including bootstrap. */
async function openWorkbench(t, width, height, scale) {
  const { chromium, executablePath } = await browserRuntime();
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: scale, serviceWorkers: 'block', reducedMotion: 'reduce' });
  page.setDefaultTimeout(3000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', entry => { if (entry.type() === 'error') errors.push(entry.text()); });
  await page.route('**/*', serve);
  await page.goto(origin + '/#key=fixture');
  await page.waitForFunction(() => window.H?.state.version === 'fixture');
  return { page, errors };
}

for (const [width, height, scale] of [[1266, 784, 1.5], [390, 720, 1], [360, 420, 1]]) {
  test('长通知保留可用的顶部切换、输入和操作区 ' + width + '×' + height + ' @' + scale, async t => {
    const { page, errors } = await openWorkbench(t, width, height, scale);
    const input = page.locator('#input');
    await input.fill('普通草稿');
    const stack = page.locator('#toasts');
    assert.equal(await stack.getAttribute('aria-live'), 'polite');
    await page.evaluate(text => H.toast(text, 'error', { ms: 60000 }), message);
    const initial = await checkPlacement(page);
    const text = stack.getByRole('alert').locator('.toast-text');
    assert.equal(await text.textContent(), message);
    await text.focus();
    await page.keyboard.press('PageDown');
    await page.waitForFunction(() => document.querySelector('.toast-text').scrollTop > 0);
    await stack.getByRole('button', { name: '关闭' }).click();
    assert.equal(await stack.locator('.toast').count(), 0);

    await page.evaluate(text => {
      window.clicked = [];
      for (let i = 0; i < 5; i++) H.toast(i + text, 'error', { ms: 60000,
        action: { label: '查看详情', run: () => window.clicked.push(i) } });
    }, message);
    assert.deepEqual(await stack.locator('.toast-text').allTextContents(), [1, 2, 3, 4].map(i => i + message));
    await checkPlacement(page);
    const draft = '增高编辑器\n'.repeat(40);
    await input.fill(draft);
    assert.ok(await checkPlacement(page) > initial);
    assert.ok(await stack.evaluate(el => el.scrollHeight > el.clientHeight));
    if (width === 1266) {
      await page.locator('#btn-toggle-right').click();
      await checkPlacement(page);
    }
    await stack.getByRole('button', { name: '查看详情' }).last().click();
    await stack.getByRole('button', { name: '查看详情' }).first().press('Enter');
    assert.deepEqual(await page.evaluate(() => window.clicked), [4, 1]);
    await stack.getByRole('button', { name: '关闭' }).last().click();
    await stack.getByRole('button', { name: '关闭' }).click();
    assert.equal(await stack.locator('.toast').count(), 0);
    assert.equal(await stack.evaluate(el => getComputedStyle(el).pointerEvents), 'none');
    assert.equal(await input.inputValue(), draft);
    assert.deepEqual(errors, []);
  });
}

test('窄矮窗图文编辑区可滚动，调整窗口后通知仍在工具栏之间', async t => {
  const { page, errors } = await openWorkbench(t, 390, 720, 1);
  await page.locator('#input').fill('图文草稿\n'.repeat(40));
  await page.evaluate(async text => {
    const canvas = document.createElement('canvas');
    const png = await new Promise(resolve => canvas.toBlob(resolve));
    const data = new DataTransfer();
    data.items.add(new File([png], 'fixture.png', { type: 'image/png' }));
    document.activeElement.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
    H.toast(text, 'info', { ms: 60000 });
  }, message);
  const editor = page.locator('#attachments.inline-composer');
  await editor.locator('.att-media:not(.att-processing)').waitFor();
  await checkPlacement(page);
  await page.setViewportSize({ width: 360, height: 420 });
  await checkPlacement(page);
  assert.ok(await editor.evaluate(el => el.scrollHeight > el.clientHeight && getComputedStyle(el).overflowY === 'auto'));
  await page.locator('#toasts').getByRole('status').getByRole('button', { name: '关闭' }).click();
  await page.evaluate(() => H.toast('短通知', 'info', { ms: 150 }));
  await page.locator('#toasts .toast').waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
});

/** Relative luminance for the computed sRGB text and sidebar colors. */
function luminance(rgb) {
  const [r, g, b] = rgb.match(/\d+/g).map(n => Number(n) / 255)
    .map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

test('隐藏的构建指纹按钮沿用侧栏底色和可读前景，支持亮暗及高对比度', async t => {
  const { page, errors } = await openWorkbench(t, 1266, 784, 1.5);
  for (const colorScheme of ['light', 'dark']) {
    for (const forcedColors of ['none', 'active']) {
      await page.emulateMedia({ colorScheme, forcedColors });
      const style = await page.locator('#build-fingerprint').evaluate((button, theme) => {
        document.documentElement.dataset.theme = theme;
        const css = getComputedStyle(button);
        return { hidden: button.hidden, color: css.color, foreground: getComputedStyle(document.body).color,
          background: css.backgroundColor, sidebar: getComputedStyle(button.closest('.sidebar')).backgroundColor,
          border: [css.borderTopStyle, css.borderTopWidth] };
      }, colorScheme);
      assert.equal(style.hidden, true);
      // Forced colors replace RGB with the system canvas color even when alpha is zero.
      if (forcedColors === 'active') assert.match(style.background, /^rgba\(\d+, \d+, \d+, 0\)$/);
      else assert.equal(style.background, 'rgba(0, 0, 0, 0)');
      assert.deepEqual(style.border, ['solid', '1px']);
      assert.equal(style.color, style.foreground);
      const [lo, hi] = [luminance(style.color), luminance(style.sidebar)].sort((a, b) => a - b);
      assert.ok((hi + 0.05) / (lo + 0.05) >= 4.5, JSON.stringify(style));
    }
  }
  assert.deepEqual(errors, []);
});
