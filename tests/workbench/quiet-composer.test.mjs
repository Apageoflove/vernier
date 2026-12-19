/** Exercise the native workbench controls in an isolated Chromium profile with no external requests. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defaultSettings } from '../../src/chat/store.ts';
import { localChromium } from '../../src/workbench/preview-chromium.ts';
import { requirePlaywrightRoot } from './playwright-root.mjs';

const title = '## **发布** [记录](https://example.invalid/) · `a_b`';
const model = { id: 'offline/long-test-model-with-a-long-id', label: '中文模型名称', reasoning: true, vision: true, contextWindow: 32000 };
const usage = { turns: 12, steps: 34, input: 2000, cacheRead: 500, cacheWrite: 100, output: 400, todayTokens: 8500, costs: [], byTurn: [],
  context: { windowKnown: true, contextWindow: 32000, usedTokens: 8000, systemTokens: 500, toolsTokens: 500, messageTokens: 7000 } };

/** Serve the welcome page or an existing conversation with local model metadata and usage. */
async function fixture(t, running = false, conversationTitle = title, homeWidth, { rightWidth, receipt } = {}) {
  const { chromium } = await import(pathToFileURL(join(requirePlaywrightRoot(), 'playwright/node_modules/playwright/index.mjs')));
  const browser = await chromium.launch({ executablePath: localChromium() });
  const page = await browser.newPage({ viewport: homeWidth ? { width: homeWidth, height: 783 } : { width: 1280, height: 800 },
    deviceScaleFactor: homeWidth ? 1.5 : 1, reducedMotion: 'reduce', serviceWorkers: 'block' });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  t.after(async () => { await browser.close(); assert.deepEqual(errors, []); });
  const conversation = { id: 'active', title: conversationTitle, pinned: true, origin: 'user', mode: 'chat', lastStatus: running ? 'running' : 'idle',
    permission: 'ask', modelId: model.id, thinking: 'medium', updatedAt: '2026-01-01T00:00:00Z' };
  const turns = Array.from({ length: 12 }, (_, i) => ({ id: 'turn-' + i, conversationId: conversation.id, status: 'done',
    userText: '保留原文 ' + i, modelId: model.id, startedAt: conversation.updatedAt, endedAt: conversation.updatedAt,
    attachments: [], blocks: [{ id: 'answer-' + i, kind: 'text', text: '这里是中文正文。'.repeat(12) }] }));
  const replies = {
    '/api/chat/bootstrap': { settings: defaultSettings(), conversations: [conversation], models: [model] },
    '/api/chat/conversations/active': { conversation, turns },
    '/api/chat/conversations/active/usage': usage,
    '/api/chat/conversations/active/ledger': { items: [{ id: 'a', text: '检查', status: 'open' }] },
    '/api/chat/automation': { approvals: [], rules: [], runs: [], events: [], notices: [], asOf: 0 },
  };
  page.setDefaultTimeout(3000);
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== 'http://workbench.test') { errors.push(url.origin); return route.abort(); }
    if (url.pathname === '/api/chat/events') return route.fulfill({ contentType: 'text/event-stream', body: '' });
    if (url.pathname.startsWith('/api/')) return route.fulfill({ json: replies[url.pathname] ?? {} });
    const path = url.pathname === '/' ? '/index.html' : url.pathname;
    await route.fulfill({ path: fileURLToPath(new URL('../../workbench' + path, import.meta.url)) });
  });
  if (receipt) await page.addInitScript(info => {
    window.harnessDesktop = { isDesktop: true, sessionKey: () => 'fixture', buildInfo: () => info,
      onOpenConversation: open => window.addEventListener('fixture-open', event => open(event.detail)) };
  }, receipt);
  if (rightWidth) await page.addInitScript(width => localStorage.setItem('zh.v2.rightW', String(width)), rightWidth);
  // This suite pins the legacy 328/380px split, inline slider and simultaneous send/stop.
  // The responsive surface has distinct geometry covered by the current-view tests.
  await page.goto('http://workbench.test/?view=legacy#key=fixture');
  assert.equal(await page.locator('html[data-presentation]').count(), 0);
  await page.waitForFunction(() => window.H?.state.settings);
  if (homeWidth) return page;
  // Keep the asynchronous open inside the page. Waiting for the rendered turn avoids
  // retaining a transient browser promise across the fixture's mock requests.
  await page.evaluate(() => { void H.actions.open('active'); });
  await page.locator('#chat .turn-foot').last().waitFor();
  assert.equal(await page.evaluate(() => H.current()?.id), 'active');
  return page;
}

/** Check real hit targets, including visibility inherited from all toolbar ancestors. */
async function checkBar(page, running) {
  // The panel and composer have separate ResizeObservers. Read hit targets after both have painted.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const bar = page.locator('.composer-bar');
  assert.doesNotMatch(await bar.innerText(), /\p{Script=Han}/u);
  assert.doesNotMatch(await page.locator('#input').getAttribute('placeholder'), /\p{Script=Han}/u);
  const buttons = await bar.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return [...el.querySelectorAll('button, input[type=range]')].filter(node => !node.closest('[popover]') && node.getClientRects().length).map(node => {
      const r = node.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      return { id: node.id || node.dataset.delivery, title: node.title, label: node.getAttribute('aria-label'),
        iconOnly: node.tagName !== 'BUTTON' || (Boolean(node.querySelector('svg')) && !node.innerText.trim()),
        visible: node.checkVisibility({ opacityProperty: true, visibilityProperty: true }), hit: node.contains(document.elementFromPoint(x, y)),
        aligned: Math.abs(y - (rect.bottom - 16)) <= 2, width: r.width, height: r.height, left: r.left, right: r.right };
    });
  });
  for (const id of ['btn-composer-tools', 'chip-permission', 'chip-model', 'ctx-ring', 'btn-send', ...(running ? ['steer', 'followUp', 'btn-stop'] : [])]) {
    assert.ok(buttons.some(b => b.id === id), id);
  }
  for (const [i, b] of buttons.entries()) {
    assert.ok(b.iconOnly, JSON.stringify(b));
    assert.ok(b.visible && b.hit && b.aligned && b.height >= 24 && b.width >= 24, JSON.stringify(b));
    assert.match(b.title, /\p{Script=Han}/u);
    assert.match(b.label, /\p{Script=Han}/u);
    assert.ok(buttons.slice(0, i).every(a => a.right <= b.left || b.right <= a.left), b.id);
  }
  assert.ok(await bar.evaluate(el => el.offsetHeight <= 44 && [el, ...el.querySelectorAll('.bar-left,.bar-right')].every(n => n.scrollWidth <= n.clientWidth + 1)));
}

/** Measure a live toast after the chat resize observer has positioned it. */
async function checkNotice(toast, open, width) {
  await toast.locator('.toast-close').click({ trial: true });
  const sample = await toast.evaluate(node => {
    const chat = document.querySelector('#chat-scroll'), content = document.querySelector('#chat');
    const notice = node.getBoundingClientRect();
    const blocked = [...document.querySelectorAll('#chat .empty h2, #chat .empty button, #composer, #btn-toggle-right')]
      .filter(el => {
        const r = el.getBoundingClientRect();
        return r.width && r.height && r.left < notice.right && r.right > notice.left && r.top < notice.bottom && r.bottom > notice.top;
      }).map(el => el.id || el.className || el.tagName);
    const close = document.querySelector('#btn-close-right').getBoundingClientRect();
    return { right: notice.right, top: notice.top, bottom: notice.bottom, panelLeft: document.querySelector('#panel').getBoundingClientRect().left,
      titleTop: chat.querySelector('.empty h2').getBoundingClientRect().top,
      contentWidth: content.clientWidth, contentScrollWidth: content.scrollWidth,
      tabsBottom: document.querySelector('#panel .panel-tabs').getBoundingClientRect().bottom,
      scrollWidth: chat.scrollWidth, clientWidth: chat.clientWidth, blocked,
      toastOverPanelClose: !!close.width && node.contains(document.elementFromPoint(close.x + close.width / 2, close.y + close.height / 2)) };
  });
  assert.deepEqual(sample.blocked, [], JSON.stringify({ width, open, ...sample }));
  assert.ok(sample.contentWidth > 0 && sample.contentScrollWidth <= sample.contentWidth + 1, JSON.stringify(sample));
  assert.ok(sample.bottom <= sample.titleTop, JSON.stringify(sample));
  if (open) {
    if (width === 320) assert.ok(sample.top >= sample.tabsBottom, JSON.stringify(sample));
    else assert.ok(sample.right <= sample.panelLeft, JSON.stringify(sample));
  }
  return sample;
}

/** Check the real scrollport, the inner welcome scroller and each clickable item's full bounds. */
async function checkChatSpace(page, open, welcome) {
  const geometry = await page.evaluate(({ open, welcome }) => {
    const chat = document.querySelector('#chat-scroll'), content = document.querySelector('#chat');
    const panel = document.querySelector('#panel').getBoundingClientRect();
    const edge = open ? panel.left : innerWidth;
    const scroll = chat.getBoundingClientRect();
    const targets = welcome ? '.suggest-item,.project-chip' : '.turn-foot .foot-actions button,.user-bubble';
    const covered = [...content.querySelectorAll(targets)].filter(node => {
      const r = node.getBoundingClientRect();
      return r.width && (r.left < scroll.left || r.right > edge || (welcome && (r.top < scroll.top || r.bottom > scroll.bottom)));
    });
    return { edge, right: scroll.right, left: scroll.left, covered: covered.length,
      overflow: [document.documentElement, chat, content].map(n => n.scrollWidth - n.clientWidth),
      vertical: Math.max(chat.scrollHeight - chat.clientHeight, content.scrollHeight - content.clientHeight) };
  }, { open, welcome });
  const detail = JSON.stringify({ open, welcome, ...geometry });
  assert.equal(geometry.right, geometry.edge, detail);
  assert.equal(geometry.left, 0, detail);
  assert.equal(geometry.covered, 0, detail);
  assert.ok(geometry.overflow.every(delta => delta <= 1), detail);
  if (welcome) assert.ok(geometry.vertical <= 1, detail);
}

for (const [width, side] of [[866, 328], [760, 380], [960, 380]]) {
  test(`chat reserves the open panel at ${width}px and returns the full width on close`, async t => {
    const page = await fixture(t, false, title, width, { rightWidth: side });
    const panel = page.locator('#panel'), toggle = page.locator('#btn-toggle-right');
    await page.getByText('先选择一个项目文件夹', { exact: true }).waitFor();
    for (const open of [true, false]) {
      await toggle.click();
      await panel.waitFor({ state: open ? 'visible' : 'hidden' });
      if (open) assert.equal((await panel.boundingBox()).width, side);
      await checkChatSpace(page, open, true);
      const suggestions = page.locator('.suggest-item');
      assert.equal(await suggestions.count(), 4);
      for (const suggestion of await suggestions.all()) await suggestion.click({ trial: true });
      assert.ok(await page.locator('.empty-hint').evaluate(hint => {
        const range = document.createRange();
        range.selectNodeContents(hint.lastChild);
        const rows = new Set([...hint.querySelectorAll('kbd')].map(key => key.offsetTop));
        return rows.size === 1 && range.getClientRects().length === 1;
      }), 'keep the shortcut keys and labels together');
      await page.evaluate(() => H.toast('请核对项目目录和访问权限，确认无误后再继续。'.repeat(7), 'warning'));
      const toast = page.locator('#toasts .toast').last();
      const sample = await checkNotice(toast, open, width);
      assert.ok(Math.abs(sample.right - (open ? sample.panelLeft : width) + 12) <= 1, JSON.stringify(sample));
      await toast.locator('.toast-close').click();
    }
    await page.evaluate(() => H.actions.open('active'));
    await page.locator('#chat .turn-foot').last().waitFor();
    const input = page.locator('#input'), jump = page.locator('#to-bottom');
    await input.fill('保留这段中文草稿');
    for (const open of [true, false]) {
      await toggle.click();
      await panel.waitFor({ state: open ? 'visible' : 'hidden' });
      await checkChatSpace(page, open, false);
      await page.locator('#chat-scroll').evaluate(el => { el.scrollTop = 0; });
      await jump.waitFor();
      const box = await jump.boundingBox(), scroll = await page.locator('#chat-scroll').boundingBox();
      assert.ok(Math.abs(box.x + box.width / 2 - scroll.width / 2) <= 1);
      await page.locator('.turn-foot .foot-actions button').first().click({ trial: true });
      await jump.click();
      await jump.waitFor({ state: 'hidden' });
      await input.click({ trial: true });
      await checkBar(page, false);
      assert.equal(await input.inputValue(), '保留这段中文草稿');
    }
  });
}

/** Follow the same desktop bridge button across breakpoints and verify its original details dialog. */
test('the live fingerprint follows the sidebar without covering the title or changing the receipt', async t => {
  const receipt = { buildId: 'abcd1234'.repeat(8), shell: 'b'.repeat(64), backend: 'c'.repeat(64), renderer: 'd'.repeat(64) };
  const page = await fixture(t, false, title, 1280, { receipt });
  await page.evaluate(() => H.actions.open('active'));
  const badge = page.locator('#build-fingerprint');
  await badge.waitFor();
  const original = await badge.elementHandle();
  /** Verify geometry and activate the original button through real pointer events. */
  async function verify(collapsed) {
    assert.equal(await badge.count(), 1);
    assert.equal(await badge.innerText(), receipt.buildId.slice(0, 8));
    assert.equal(await badge.getAttribute('data-verified'), 'true');
    assert.ok(await badge.evaluate((node, first) => node === first, original));
    const sample = await badge.evaluate(node => {
      const b = node.getBoundingClientRect(), heading = document.querySelector('#conv-title').getBoundingClientRect();
      const header = document.querySelector('.topbar');
      return { hit: node.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)),
        inHeader: header.contains(node), inFoot: node.matches('.sidebar-foot > #conn + #build-fingerprint'),
        overflow: Math.max(document.documentElement.scrollWidth - innerWidth, header.scrollWidth - header.clientWidth),
        titleClear: heading.width >= 42 && (heading.right <= b.left || b.right <= heading.left),
        visible: b.width > 0 && b.height >= 24 && b.left >= 0 && b.right <= innerWidth && b.top >= 0 && b.bottom <= innerHeight };
    });
    assert.ok(sample.visible && sample.hit && sample.overflow <= 1, JSON.stringify(sample));
    assert.equal(sample.inFoot, !collapsed);
    assert.equal(sample.inHeader, collapsed);
    if (collapsed) assert.ok(sample.titleClear);
    await badge.click();
    const details = page.getByRole('dialog', { name: '构建详情' });
    for (const digest of Object.values(receipt)) assert.ok((await details.innerText()).includes(digest));
    await details.getByRole('button', { name: '知道了' }).click();
  }
  await verify(false);
  await page.locator('#btn-collapse-left').click();
  await verify(true);
  await page.locator('#btn-open-left').click();
  await verify(false);
  for (const width of [866, 760, 960, 320]) {
    await page.setViewportSize({ width, height: 783 });
    await page.locator('#btn-open-left').waitFor();
    await verify(true);
    await page.locator('#btn-toggle-right').click();
    await verify(true);
    await page.locator('#btn-open-left').click();
    await verify(false);
    await page.locator('#btn-collapse-left').click();
    await page.locator('#btn-close-right').click();
  }
  await page.setViewportSize({ width: 1280, height: 783 });
  await page.locator('#sidebar').waitFor();
  await verify(false);
});

test('a collapsed sidebar cannot invent a fingerprint for a missing or incomplete receipt', async t => {
  const web = await fixture(t, false, title, 866);
  assert.ok(await web.locator('#build-fingerprint').isHidden());
  const page = await fixture(t, false, title, 866, { receipt: { buildId: 'a'.repeat(64) } });
  const badge = page.locator('#build-fingerprint');
  assert.equal(await badge.getAttribute('data-verified'), 'false');
  assert.equal(await badge.textContent(), '未核验');
  await badge.click();
  await page.getByRole('dialog', { name: '构建详情' }).getByText(/缺少本次启动的完整回执/).waitFor();
});

// Match the native client widths after window borders and the 1175-pixel capture at 150% scaling.
for (const width of [1266, 866]) {
  test(`welcome page stays within the chat scroller at ${width}px with either panel state`, async t => {
    const page = await fixture(t, false, title, width);
    const panel = page.locator('#panel'), samples = [];
    assert.equal(await page.evaluate(() => devicePixelRatio), 1.5);
    await page.locator('#chat .empty h2').waitFor();
    for (const open of [true, false]) {
      await page.locator('#btn-toggle-right').click();
      await panel.waitFor({ state: open ? 'visible' : 'hidden' });
      await page.evaluate(() => H.toast('请核对当前项目和访问权限。', 'warning'));
      const toast = page.locator('#toasts .toast').last();
      const sample = await checkNotice(toast, open, width);
      t.diagnostic(JSON.stringify({ width, open, ...sample }));
      samples.push(sample);
      await checkBar(page, false);
      await toast.locator('.toast-close').press('Enter');
    }

    await page.locator('#chat .suggest-item').last().click({ trial: true });
    // The welcome page has no usage data. Check the populated footer at the same scale.
    await page.evaluate(() => H.actions.open('active'));
    await page.locator('#requirements-chip').waitFor();
    await page.locator('#chat-status .stats-cost-entry').waitFor();
    for (const open of [true, false]) {
      await page.locator('#btn-toggle-right').click();
      await panel.waitFor({ state: open ? 'visible' : 'hidden' });
      assert.ok(await page.locator('#chat-status').evaluate(el => {
        const centers = [...el.querySelectorAll('#requirements-chip, .stats-pill, .stats-btn')]
          .map(item => item.getBoundingClientRect()).filter(r => r.height).map(r => r.top + r.height / 2);
        return centers.length >= 3 && Math.max(...centers) - Math.min(...centers) <= 1 && el.scrollWidth <= el.clientWidth + 1;
      }), `wrapped status at ${width}px, panel open=${open}`);
    }
    for (const { scrollWidth, clientWidth, toastOverPanelClose } of samples) {
      assert.ok(clientWidth > 0 && scrollWidth <= clientWidth + 1, `#chat-scroll: ${scrollWidth} > ${clientWidth} + 1`);
      assert.equal(toastOverPanelClose, false, 'a notice must not cover the panel close button');
    }
  });
}

// Keep the same live notice across the panel transition, including a full-width drawer.
for (const width of [1266, 866, 640, 320]) {
  for (const [language, message] of [
    ['Chinese', '请核对当前项目、访问权限和待审批的文件，确认无误后再继续操作。'.repeat(5)],
    ['English', 'Check the current project, access permissions and files awaiting approval before continuing. '.repeat(4).trim()],
  ]) {
    test(`long ${language} toast leaves the panel close button clickable at ${width}px`, async t => {
      const page = await fixture(t, false, title, width);
      assert.deepEqual(await page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio]), [width, 783, 1.5]);
      await page.locator('#chat .empty h2').waitFor();
      const panel = page.locator('#panel');
      await page.evaluate(text => H.toast(text, 'warning'), message);
      const toast = page.locator('#toasts .toast').filter({ hasText: message });
      await toast.waitFor();
      for (const open of [false, true]) {
        if (open) await page.locator('#btn-toggle-right').click();
        await panel.waitFor({ state: open ? 'visible' : 'hidden' });
        await checkNotice(toast, open, width);
        assert.ok(await toast.evaluate(node => {
          const r = node.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= innerWidth &&
            r.top >= 0 && r.bottom <= document.querySelector('#composer').getBoundingClientRect().top &&
            node.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
        }), `notice must remain visible with panel open=${open}`);
        await checkBar(page, false);
      }

      // A locator click could retry until the notice disappears. Hit the button once while it is live.
      const box = await page.locator('#btn-close-right').boundingBox();
      assert.ok(box);
      const x = box.x + box.width / 2, y = box.y + box.height / 2;
      const toastOverPanelClose = await toast.evaluate((node, point) =>
        node.contains(document.elementFromPoint(point.x, point.y)), { x, y });
      await page.mouse.click(x, y);
      const closed = await panel.isHidden(), noticeVisible = await toast.isVisible();
      t.diagnostic(JSON.stringify({ width, language, toastOverPanelClose, closed, noticeVisible }));
      assert.equal(closed, true, 'the first pointer click must close the panel');
      assert.equal(toastOverPanelClose, false);
      assert.equal(noticeVisible, true, 'closing the panel must leave the notice visible');
      await page.locator('#btn-toggle-right').click();
      await panel.waitFor();
      await toast.locator('.toast-close').click();
      assert.ok(await toast.isHidden() && await panel.isVisible(), 'dismissing the notice must leave the drawer open');
    });
  }
}

test('one row of named icon controls preserves text, menu access and keyboard hints', async t => {
  const page = await fixture(t, true);
  await page.locator('#input').fill('你好，保留输入');
  await checkBar(page, true);
  const modelButton = page.locator('#chip-model');
  assert.match(await modelButton.getAttribute('aria-label'), /切换模型.*offline\/long-test-model/);
  await modelButton.click();
  await page.getByRole('searchbox', { name: '搜索模型' }).waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.model-pop').count(), 0);
  assert.equal(await page.locator('#input').inputValue(), '你好，保留输入');
  for (const id of ['btn-prompt-draft', 'btn-prompt-optimize', 'think-range']) await page.locator('#' + id).click({ trial: true });
  const permission = page.locator('#chip-permission');
  await permission.focus();
  await page.getByRole('tooltip').filter({ hasText: '手动确认' }).waitFor();
  await permission.press('Enter');
  await page.locator('#permission-menu:popover-open').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('#permission-menu').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#input').inputValue(), '你好，保留输入');
  await page.setViewportSize({ width: 360, height: 720 });
  await checkBar(page, true);
  await page.locator('#btn-composer-tools').click();
  await page.locator('#composer-tools #btn-attach').click({ trial: true });
  await page.getByRole('button', { name: '整理任务描述', exact: true }).click();
  await page.getByRole('dialog', { name: '整理任务描述' }).waitFor();
});

test('sidebars preserve writing space and the narrow detail drawer closes from the keyboard', async t => {
  const page = await fixture(t, true);
  await page.locator('#input').fill('面板布局');
  const panel = page.locator('#panel'), center = page.locator('#center');
  for (const width of [1280, 1024, 690, 390, 320]) {
    await page.setViewportSize({ width, height: 760 });
    await page.waitForFunction(() => document.querySelector('#app').classList.contains('narrow-left') === (innerWidth <= 960));
    await checkBar(page, true);
    const before = await center.boundingBox();
    await page.locator('#btn-toggle-right').click();
    await panel.waitFor();
    const box = await panel.boundingBox(), after = await center.boundingBox();
    assert.ok(box.width >= 300 && box.width <= 380 && box.x + box.width <= width + 1, JSON.stringify(box));
    if (width > 960) {
      const left = await page.locator('#sidebar').boundingBox();
      assert.ok(left.width >= 210 && left.width <= 252);
      assert.ok(after.width >= 440 && after.width < before.width);
    } else {
      assert.equal(after.width, before.width);
      assert.ok(box.y + box.height <= (await page.locator('#composer').boundingBox()).y);
    }
    await checkBar(page, true);
    await page.locator('#btn-close-right').click({ trial: true });
    if (width > 960) await page.locator('#btn-close-right').click();
    else await page.locator('#btn-close-right').press('Escape');
    await panel.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => document.activeElement.id), 'btn-toggle-right');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
  }
});

test('a narrow idle composer keeps draft controls and Chinese clipboard data with its image', async t => {
  const page = await fixture(t);
  await page.setViewportSize({ width: 400, height: 800 });
  const input = page.locator('#input');
  await input.fill('粘贴');
  await page.getByRole('button', { name: '整理任务描述', exact: true }).click({ trial: true });
  await input.press('ArrowLeft');
  await page.evaluate(async () => {
    const data = new DataTransfer();
    const blob = await new Promise(resolve => document.createElement('canvas').toBlob(resolve));
    data.items.add(new File([blob], '样图.png', { type: 'image/png' }));
    data.setData('text/plain', '中文内容');
    document.activeElement.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
  });
  await page.locator('.inline-composer [data-att-id][title*="样图.png"]').waitFor();
  assert.equal(await input.inputValue(), '粘中文内容贴');
  assert.match(await page.locator('.inline-composer').innerText(), /粘中文内容/);
  await checkBar(page, false);
});

test('conversation labels omit Markdown but rename preserves the source', async t => {
  const page = await fixture(t);
  const row = page.locator('.conv[data-id=active]').first();
  const plain = '发布 记录 · a_b';
  assert.equal(await page.locator('#conv-title').innerText(), plain);
  assert.equal(await row.locator('.conv-title').innerText(), plain);
  assert.equal(await page.title(), plain + ' · Trutina');
  await row.press('F2');
  assert.equal(await row.locator('.rename-input').inputValue(), title);
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => H.current().title), title);
});

test('jump button stays outside the growing editor and narrow message actions stay horizontal', async t => {
  const page = await fixture(t);
  await page.setViewportSize({ width: 390, height: 740 });
  await page.locator('#input').fill('输入多行\n'.repeat(5));
  const scroll = page.locator('#chat-scroll'), jump = page.locator('#to-bottom');
  await scroll.evaluate(el => { el.scrollTop = 0; });
  await jump.waitFor();
  const b = await jump.boundingBox(), editor = await page.locator('#composer').boundingBox();
  assert.equal(await jump.innerText(), '');
  assert.equal(await jump.getAttribute('aria-label'), '回到底部');
  assert.equal(b.width, b.height);
  assert.ok(b.width >= 32 && await jump.evaluate(el => getComputedStyle(el).borderRadius === '50%'));
  assert.ok(editor.y - b.y - b.height >= 4 && editor.y - b.y - b.height <= 16, JSON.stringify({ b, editor }));
  const viewport = await scroll.boundingBox();
  assert.ok(viewport.y + viewport.height <= b.y);
  const inject = page.getByRole('button', { name: '本轮注入', exact: true }).first();
  assert.ok(await inject.evaluate(el => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return range.getClientRects().length === 1 && el.getBoundingClientRect().right <= innerWidth;
  }));
  await jump.click();
  await jump.waitFor({ state: 'hidden' });
  assert.ok(await scroll.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight <= 1));
});

test('usage keeps compact figures, keyboard billing details and the context breakdown', async t => {
  const page = await fixture(t);
  const status = page.locator('#chat-status');
  await status.locator('.stats-cost-entry').waitFor();
  await page.locator('#requirements-chip').waitFor();
  for (const width of [1280, 1024, 390, 320]) {
    await page.setViewportSize({ width, height: 740 });
    assert.doesNotMatch(await status.innerText(), /\p{Script=Han}/u);
    assert.match(await status.innerText(), /25%/);
    assert.ok(await status.evaluate(el => el.offsetHeight <= 44 && [el, ...el.querySelectorAll('.stats-dock,.stats-left')].every(node => node.scrollWidth <= node.clientWidth + 1)));
    for (const button of ['#requirements-chip', '.stats-cost-entry', '.stats-ctx']) await status.locator(button).click({ trial: true });
  }
  await status.getByRole('button', { name: '账单', exact: true }).press('Enter');
  const bill = page.getByRole('dialog', { name: '会话账单' });
  await bill.waitFor();
  for (const item of ['12 轮', '34 步', '今日', '缓存读', '缓存写', '输出']) assert.ok((await bill.innerText()).includes(item), item);
  await page.keyboard.press('Escape');
  await status.locator('.stats-ctx').press('Enter');
  await page.getByRole('dialog', { name: '上下文占用明细' }).getByText('工具定义').waitFor();
});

test('desktop keeps reasoning and optimize within reach and respects the widest saved panels', async t => {
  const page = await fixture(t, true);
  await page.setViewportSize({ width: 1024, height: 760 });
  await page.locator('#input').fill('校验桌面按钮');
  await page.locator('#btn-toggle-right').click();
  await page.locator('#panel').waitFor();
  await checkBar(page, true);
  for (const id of ['think-range', 'btn-prompt-optimize']) {
    const control = page.locator('#' + id);
    assert.ok(await control.isVisible(), id);
    await control.click({ trial: true });
  }
  const panel = page.locator('#panel');
  for (let i = 0; i < 2; i++) await page.locator('#resize-left').press('ArrowRight');
  for (let i = 0; i < 4; i++) await page.locator('#resize-right').press('ArrowLeft');
  assert.equal((await page.locator('#sidebar').boundingBox()).width, 252);
  assert.equal((await panel.boundingBox()).width, 380);
  await page.setViewportSize({ width: 961, height: 720 });
  const box = await panel.boundingBox();
  assert.ok(box.x + box.width <= 961 && box.width >= 300, JSON.stringify(box));
  await checkBar(page, true);
  await page.locator('#btn-close-right').click();
});

test('panel resizing preserves bottom tracking and the empty context meter remains legible', async t => {
  const page = await fixture(t);
  const scroll = page.locator('#chat-scroll');
  await scroll.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await page.waitForFunction(() => H.state.pinned);
  await page.locator('#btn-toggle-right').click();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.ok(await scroll.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight <= 1));
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme });
    const contrast = await page.locator('#ctx-ring .ring-bg').evaluate(ring => {
      const ctx = document.createElement('canvas').getContext('2d');
      /** Composite translucent track paint over the actual input background. */
      function luminance(color) {
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 1, 1);
        const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, value => value / 255)
          .map(x => x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4);
        return .2126 * r + .7152 * g + .0722 * b + .05;
      }
      const bg = luminance(getComputedStyle(ring.closest('form')).backgroundColor);
      const fg = luminance(getComputedStyle(ring).stroke);
      return Math.max(bg, fg) / Math.min(bg, fg);
    });
    assert.ok(contrast >= 3, colorScheme + ' meter contrast ' + contrast);
  }
});

test('read only guidance stays visible outside the quiet editor', async t => {
  const page = await fixture(t);
  await page.evaluate(() => { H.current().origin = 'automation:fixture'; H.composer.sync(); });
  const input = page.locator('#input');
  assert.ok(await input.isDisabled());
  assert.doesNotMatch(await input.getAttribute('placeholder'), /\p{Script=Han}/u);
  const notice = page.getByText('这是自动化运行记录，请在自动化工作台查看或审批。', { exact: true });
  assert.ok(await notice.isVisible());
  assert.ok(await notice.evaluate(el => !el.closest('#composer')));
  await page.evaluate(() => { H.current().origin = 'user'; H.composer.sync(); });
  assert.ok(await input.isEnabled());
  assert.ok(await notice.isHidden());
});

test('truncated emphasis in a real generated title is display-only and bounded', async t => {
  const raw = '请制作一支 **30 秒、16:9 横版的纯 JavaScr';
  const plain = '请制作一支 30 秒、16:9 横版的纯 JavaScr';
  const page = await fixture(t, false, raw);
  const row = page.locator('.conv[data-id=active]').first();
  assert.equal(await page.title(), plain + ' · Trutina');
  assert.equal(await page.locator('#conv-title').innerText(), plain);
  assert.equal(await row.locator('.conv-title').innerText(), plain);
  await row.press('F2');
  assert.equal(await row.locator('.rename-input').inputValue(), raw);
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => H.current().title), raw);
  const literal = 'a_b、C++、x ** 2';
  assert.equal(await page.evaluate(s => H.displayTitle(s), literal), literal);
  assert.equal(await page.evaluate(() => H.displayTitle('`**保留代码`')), '**保留代码');
  assert.ok(await page.evaluate(() => H.displayTitle('**很长'.repeat(10000)).length <= 512));
  assert.equal(await page.evaluate(() => H.displayTitle({})), '新对话');
});
