/** Drive the real destination controls with persistent notices in the local Chromium fixture. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { workbench } from './alignment-ui-fixture.mjs';

/** Keep the destination data local and independent of any provider. */
function respond({ path }) {
  if (path === '/api/chat/automation') return { approvals: [], rules: [], runs: [], events: [], notices: [], asOf: 1 };
  if (path.startsWith('/api/chat/work-items/')) return { items: [] };
  if (path === '/api/chat/knowledge') return { status: { vector: 'disabled' }, items: [] };
  if (path === '/api/chat/knowledge/originals') return { libraries: [], items: [] };
}

/** Use several long alerts so waiting out a timer cannot make a covered control pass. */
async function notify(page) {
  await page.evaluate(() => {
    window.toastActions = [];
    for (let i = 0; i < 4; i++) window.H.toast(i + ' 本地网关不可达\n' + '连接详情'.repeat(250), 'error',
      { ms: 60000, action: { label: '查看详情', run: () => window.toastActions.push(i) } });
  });
}

/** Measure the occupied space and the real scrollable area after a destination change. */
async function placement(page, view) {
  const bounds = await page.evaluate(selector => {
    const el = document.querySelector('#toasts');
    const rect = name => document.querySelector(name).getBoundingClientRect().toJSON();
    return { stack: rect('#toasts'), center: rect('#center'), header: rect('.topbar'), view: rect(selector),
      scrollable: el.scrollHeight > el.clientHeight, fits: el.scrollWidth <= el.clientWidth, height: innerHeight };
  }, view);
  const { stack, center, header, view: content } = bounds;
  assert.ok(stack.top >= header.bottom && stack.bottom <= content.top, JSON.stringify(bounds));
  assert.ok(stack.left >= center.left && stack.right <= center.right && bounds.fits);
  assert.ok(stack.height > 0 && stack.height < bounds.height / 2 && bounds.scrollable);
  assert.ok(content.height > 0 && content.bottom <= center.bottom);
}

test('中台项目事项、侧栏、设置及知识库保留可操作空间，通知仍能滚动和关闭', async t => {
  const { page } = await workbench(t, { respond });
  await page.setViewportSize({ width: 1280, height: 840 });
  const stack = page.locator('#toasts');
  assert.equal(await stack.count(), 1);
  assert.equal(await stack.getAttribute('aria-live'), 'polite');
  await notify(page);
  await page.locator('#btn-control-center').click();
  const project = page.locator('#automation-view').getByRole('button', { name: '项目事项', exact: true });
  await project.click();
  const dialog = page.getByRole('dialog', { name: '项目事项' });
  await dialog.getByRole('button', { name: '退出事项视图' }).click();
  await placement(page, '#automation-view');
  assert.equal(await stack.getByRole('alert').count(), 4);
  await page.locator('#btn-settings').click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  assert.ok(await settings.evaluate(d => d.matches(':modal') && d.contains(document.activeElement)));
  await settings.getByRole('button', { name: '关闭设置' }).click();
  await page.locator('#btn-knowledge').click();
  await placement(page, '#knowledge-view');
  const search = page.locator('#knowledge-view').getByRole('searchbox', { name: '检索知识库', exact: true });
  await search.fill('本地');
  assert.equal(await search.inputValue(), '本地');
  await stack.locator('.toast-text').first().focus();
  await page.keyboard.press('PageDown');
  await page.waitForFunction(() => document.querySelector('.toast-text').scrollTop > 0);
  await stack.getByRole('button', { name: '查看详情' }).last().click();
  assert.deepEqual(await page.evaluate(() => window.toastActions), [3]);
  assert.ok(await stack.evaluate(el => el.scrollTop > 0));
  await stack.getByRole('button', { name: '关闭' }).first().click();
  await page.locator('#chat-tab').click();
  await page.waitForFunction(() => {
    const box = document.querySelector('#toasts'), chat = document.querySelector('#chat-scroll').getBoundingClientRect();
    const rect = box.getBoundingClientRect();
    return getComputedStyle(box).position === 'fixed' && rect.width > 0 && rect.right <= chat.right && rect.bottom <= chat.bottom;
  });
  assert.equal(await stack.getByRole('alert').count(), 2);
});

test('窄矮窗切回聊天时恢复通知定位，最后一条关闭后中台没有空白占位', async t => {
  const { page } = await workbench(t, { respond });
  await page.setViewportSize({ width: 360, height: 420 });
  await page.locator('#automation-tab').click();
  const view = page.locator('#automation-view');
  const empty = await view.boundingBox();
  const stack = page.locator('#toasts');
  await notify(page);
  await placement(page, '#automation-view');
  await view.getByRole('button', { name: '项目事项', exact: true }).click();
  await page.getByRole('button', { name: '退出事项视图' }).click();
  await page.locator('#chat-tab').click();
  await page.waitForFunction(() => getComputedStyle(document.querySelector('#toasts')).position === 'fixed'
    && document.querySelector('#toasts').getBoundingClientRect().bottom <= document.querySelector('#chat-scroll').getBoundingClientRect().bottom);
  await page.locator('#btn-open-left').click();
  await page.locator('#btn-control-center').click();
  await placement(page, '#automation-view');
  await stack.getByRole('button', { name: '查看详情' }).last().press('Enter');
  assert.deepEqual(await page.evaluate(() => window.toastActions), [3]);
  for (let i = 0; i < 3; i++) await stack.getByRole('button', { name: '关闭' }).first().click();
  assert.equal(await stack.locator('.toast').count(), 0);
  assert.deepEqual(await view.boundingBox(), empty);
});
