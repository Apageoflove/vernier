// Exercise Workbench controls and overlapping conversation requests against offline Chromium fixtures.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defaultSettings } from '../../src/chat/store.ts';
import { requirePlaywrightRoot } from './playwright-root.mjs';
import { localChromium } from '../../src/workbench/preview-chromium.ts';

for (const legacy of [true, false]) test('Workbench interactions in Chromium · ' + (legacy ? 'legacy' : 'current'), async t => {
  const { chromium } = await import(pathToFileURL(join(requirePlaywrightRoot(), 'playwright/node_modules/playwright/index.mjs')));
  const browser = await chromium.launch({ executablePath: localChromium() });
  t.after(() => browser.close());
  const active = { id: 'active', modelId:'fixture', title: 'Active', origin: 'user', lastStatus: 'running' };
  const record = { id: 'record', title: 'Record', origin: 'automation:run', lastStatus: 'awaiting-approval' };
  const responses = {
    '/api/chat/bootstrap': { settings: defaultSettings(), models:[{id:'fixture',reasoning:true,supportedReasoningLevels:['off','medium','high']}], conversations: [active, record] },
    '/api/chat/conversations/active': { conversation: active },
    '/api/chat/conversations/record': { conversation: record },
    '/api/chat/automation': { approvals: [], rules: [], runs: [], events: [], notices: [], asOf: 0 },
  };
  /** Preserve the empty event stream and block all requests outside the test site. */
  async function routeWorkbench(route) {
    const url = new URL(route.request().url());
    if (url.hostname !== 'workbench.test') return route.abort();
    const path = url.pathname === '/' ? '/index.html' : url.pathname;
    if (path === '/api/chat/events') return route.fulfill({ contentType: 'text/event-stream', body: '' });
    if (path.startsWith('/api/')) return route.fulfill(path in responses ? { json: responses[path] } : { status: 404, json: {} });
    try {
      await route.fulfill({ path: fileURLToPath(new URL(`../../workbench${path}`, import.meta.url)) });
    } catch {
      await route.fulfill({ status: 404 });
    }
  }
  /** A new browser context keeps pending requests and saved conversation IDs local to each case. */
  async function workbenchPage() {
    const page = await browser.newPage({ viewport: { width: 850, height: 670 } });
    page.setDefaultTimeout(3000);
    await page.route('**/*', routeWorkbench);
    await page.goto('http://workbench.test/' + (legacy ? '?view=legacy' : '') + '#key=fixture');
    await page.waitForFunction(() => window.H?.state.settings);
    return page;
  }
  const page = await workbenchPage();
  const dragFile = () => page.evaluate(async () => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(['fixture'], 'fixture.png', { type: 'image/png' }));
    document.getElementById('center').dispatchEvent(new DragEvent('dragover', { dataTransfer, bubbles: true, cancelable: true }));
    // Svelte commits drag state after the native event. Check the first rendered frame.
    await new Promise(resolve => requestAnimationFrame(resolve));
    return document.getElementById('composer-drop').hidden;
  });
  const focused = () => page.evaluate(() => document.activeElement.id || document.activeElement.dataset.tab);

  await t.test('detail tab keys stay on the tabs and closing restores focus', async () => {
    await page.locator('#btn-toggle-right').click();
    await page.locator('[data-tab=changes]').press('End');
    assert.equal(await focused(), 'research');
    await page.locator('[data-tab=files]').press('ArrowRight');
    assert.equal(await focused(), 'site');
    assert.ok(await page.locator('#site-address').isVisible());
    await page.keyboard.press('End');
    assert.equal(await focused(), 'research');
    await page.keyboard.press('ArrowRight');
    assert.equal(await focused(), 'changes');
    await page.locator('#btn-close-right').press('ArrowLeft');
    assert.equal(await focused(), 'btn-close-right');
    await page.keyboard.press('Enter');
    assert.equal(await focused(), 'btn-toggle-right');
  });
  await t.test('Escape dismisses the compact popover before stopping', async () => {
    await page.evaluate(async () => {
      await H.actions.open('active');
      window.stops = 0;
      H.api.abort = async () => { window.stops++; };
    });
    await page.locator('#ctx-ring').click();
    await page.locator('#compact-info:popover-open').waitFor();
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => window.stops), 0);
    await page.locator('#compact-info:popover-open').waitFor({ state: 'hidden' });
    await page.locator('#input').press('Escape');
    assert.equal(await page.evaluate(() => window.stops), 1);
  });
  await t.test('permission menu saves explicit choices to the active conversation', async () => {
    const trigger = page.locator('#chip-permission');
    const menu = page.locator('#permission-menu');
    const ask = menu.locator('[data-permission=ask]');
    await page.evaluate(() => {
      H.api.update = (id, changes) => new Promise(resolve => {
        window.permissionPatch = { id, changes };
        window.finishPermission = () => resolve({ ...H.current(), ...changes });
      });
      H.api.revokeSessionGrants = async id => { window.revoked = id; };
    });
    await page.locator('#input').fill('fixture draft');
    assert.equal(await page.locator('#btn-send').isEnabled(), true);
    await trigger.press('ArrowDown');
    await page.waitForFunction(() => document.activeElement.dataset.permission === 'auto-edit');
    await page.keyboard.press('Home');
    assert.equal(await ask.getAttribute('aria-checked'), 'false');
    assert.equal(await page.evaluate(() => window.permissionPatch), undefined);
    await page.keyboard.press('Enter');
    assert.deepEqual(await page.evaluate(() => window.permissionPatch), { id: 'active', changes: { permission: 'ask' } });
    assert.equal(await page.locator('#btn-send').isDisabled(), true);
    await page.evaluate(() => window.finishPermission());
    await page.waitForFunction(() => document.querySelector('[data-permission=ask]').getAttribute('aria-checked') === 'true');
    assert.equal(await trigger.getAttribute('aria-label'), '会话权限：手动确认');
    await trigger.click();
    await page.waitForFunction(() => document.activeElement.dataset.permission === 'ask');
    await page.keyboard.press('Escape');
    assert.equal(await focused(), 'chip-permission');
    assert.equal(await page.evaluate(() => window.stops), 1);
    await trigger.click();
    await menu.locator('[data-permission=all]').click();
    assert.deepEqual(await page.evaluate(() => window.permissionPatch), { id: 'active', changes: { permission: 'all' } });
    await page.evaluate(() => window.finishPermission());
    await page.waitForFunction(() => document.querySelector('#chip-permission').getAttribute('aria-label') === '会话权限：全部权限');
    await trigger.click();
    {
      assert.equal(await menu.locator('#revoke-session-grants,#project-guidance').count(),0);
      assert.equal(await menu.locator('button').count(), 4);
      assert.equal(await menu.locator('[data-permission]').count(), 4);
      await page.keyboard.press('Escape');
      await page.locator('#btn-composer-tools').click();
      await page.locator('#composer-tools #revoke-session-grants').click();
    }
    assert.equal(await page.evaluate(() => window.revoked), 'active');
    await page.locator('#input').clear();
  });
  await t.test('composer controls stay disjoint in a narrow running turn', async () => {
    await page.setViewportSize({ width: 690, height: 670 });
    if (!legacy) {
      await page.evaluate(() => {
        for (const id of ['think-slider','delivery','ctx-ring','btn-stop','btn-send']) document.getElementById(id).hidden=false;
        document.getElementById('think-range').disabled=false;
      });
      await page.locator('#composer-tools #btn-send').waitFor({ state:'attached' });
      await page.locator('#thinking-menu').click();
      await page.locator('#think-slider').waitFor();
      await page.keyboard.press('Escape');
      await page.locator('#btn-composer-tools').click();
      await page.locator('#btn-send').waitFor();
      await page.keyboard.press('Escape');
    }
    const layout = await page.evaluate(legacy => {
      const keys = legacy ? ['think-slider', 'delivery', 'ctx-ring', 'btn-stop', 'btn-send']
        : ['thinking-menu','delivery','ctx-ring','btn-stop','btn-composer-tools'];
      for (const id of keys) document.getElementById(id).hidden = false;
      const toolbar = document.querySelector('.composer-bar').getBoundingClientRect();
      const rects = keys.map(id => document.getElementById(id).getBoundingClientRect());
      return rects.every((a, index) => a.width > 0 && a.left >= toolbar.left && a.right <= toolbar.right + 1 &&
        rects.slice(index + 1).every(b => a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top));
    }, legacy);
    assert.equal(layout, true);
    await page.setViewportSize({ width: 850, height: 670 });
  });
  await t.test('requirements show complete sanitized Markdown and edit on demand', async () => {
    const text = '**30 秒短片** ' + '逐句核对原始约束。'.repeat(18) + '\n\n结束内容\n<img src=x onerror="window.requirementScript=true">';
    await page.evaluate(text => {
      const items = [{ id: 'fixture', kind: 'requirement', text, turnId: null, sourceMessageId: null, evidence: '', status: 'open' }];
      H.api.ledger = async (_id, method, data) => {
        if (method === 'PATCH') Object.assign(items[0], data);
        if (method === 'POST') items.push({ ...items[0], ...data, id: 'new', status: 'open', evidence: '' });
        return { items };
      };
      void H.actions.showLedger('active');
    }, text);
    const dialog = page.getByRole('dialog', { name: '需求 0/1' });
    await dialog.getByText('结束内容', { exact: false }).waitFor();
    assert.equal(await dialog.locator('.requirement-content strong').textContent(), '30 秒短片');
    assert.equal(await dialog.getByLabel('需求文本').isVisible(), false);
    assert.equal(await dialog.locator('[onerror]').count(), 0);
    assert.equal(await page.evaluate(() => window.requirementScript), undefined);
    await dialog.getByText('编辑需求', { exact: true }).click();
    await dialog.getByRole('combobox', { name: '需求状态' }).click();
    await dialog.getByRole('option', { name: '已完成' }).click();
    await dialog.getByLabel('证据').fill('已逐句验证');
    await dialog.getByRole('button', { name: '保存' }).click();
    const saved = page.getByRole('dialog', { name: '需求 1/1' });
    await saved.getByText('已逐句验证', { exact: true }).waitFor();
    await saved.getByLabel('添加需求').fill('追加约束');
    await saved.getByRole('button', { name: '添加', exact: true }).click();
    await page.getByRole('dialog', { name: '需求 1/2' }).getByText('追加约束', { exact: true }).waitFor();
    await page.keyboard.press('Escape');
  });
  await t.test('public reasoning is displayed verbatim and raw reasoning only shows status', async () => {
    const english = '  English public summary <b>literal</b>\nCheck the file bytes.  ';
    const chinese = '已核对所有约束';
    const cases = [
      { id: 'thinking:private', text: 'Private English trace', running: true },
      { id: 'thinking:private:thinking:summary:fake', text: '私有原始推理 Private Chinese trace' },
      { id: 'thinking:summary:en', text: english },
      { id: 'thinking:summary:zh', text: chinese },
      { id: 'thinking:summary:empty', text: ' \n\t ' },
      { id: 'thinking:summary:live-empty', text: '', running: true },
    ];
    const rendered = await page.evaluate(cases => cases.map(({ running, ...block }) => {
      const el = H.renderBlock({ kind: 'thinking', ...block, endedAt: running ? undefined : 'now' },
        { running, process: !running });
      const body = el.querySelector('.think-body');
      return { text: body.textContent, markup: body.childElementCount, blockText: el.textContent };
    }), cases);
    assert.deepEqual(rendered.map(body => body.text), [
      '模型正在推理…', '模型已完成推理。', english, chinese, '模型已完成推理。', '模型正在推理…',
    ]);
    assert.ok(rendered.every(body => body.markup === 0));
    assert.doesNotMatch(rendered.map(body => body.blockText).join(' '), /Private (English|Chinese) trace|私有原始推理/u);
  });
  await t.test('readonly run leaves composer mutation controls unavailable', async () => {
    await page.evaluate(() => H.actions.open('record'));
    assert.equal(await page.locator('#input').isDisabled(), true);
    assert.equal(await page.locator('#btn-composer-tools').isDisabled(), true);
    assert.equal(await page.locator('#chip-model').isDisabled(), true);
    assert.equal(await page.locator('#chip-permission').isDisabled(), true);
    assert.equal(await page.locator('#btn-stop').isHidden(), true);
    assert.equal(await page.locator('#delivery').isHidden(), true);
    await page.keyboard.press('Control+m');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('.model-pop').count(), 0);
    assert.equal(await page.evaluate(() => window.stops), 1);
    assert.equal(await dragFile(), true);
  });
  await t.test('keyboard switch to Automation closes the model picker during a pending conversation load', async () => {
    const probe = await page.evaluateHandle(() => ({ original: H.api.conversation, opened: false }));
    try {
      await probe.evaluate((pending, conversation) => {
        H.api.conversation = (...args) => {
          if (args[0] !== conversation.id || pending.args) return pending.original.apply(H.api, args);
          pending.args = args;
          return new Promise(done => { pending.release = () => done({ conversation }); });
        };
        void H.actions.open('active').then(() => { pending.opened = true; });
        H.composer.openModelPicker();
        // Force the same overlap as a reconnect without depending on the retry timer.
        void H.api.conversation('active').then(data => { pending.second = data.conversation.id; });
      }, active);
      await page.waitForFunction(pending => pending.second === 'active', probe);
      assert.deepEqual(await probe.evaluate(pending => pending.args), ['active']);
      assert.equal(await probe.evaluate(pending => pending.opened), false);
      assert.equal(await page.locator('.model-pop').count(), 1);
      await page.locator('#chat-tab').press('ArrowRight');
      assert.equal(await focused(), 'automation-tab');
      const modelMenus = await page.locator('.model-pop').count();
      assert.equal(modelMenus, 0);
      assert.equal(await probe.evaluate(pending => pending.opened), false);
      await probe.evaluate(pending => pending.release());
      await page.waitForFunction(pending => pending.opened, probe);
      assert.equal(await focused(), 'automation-tab');
      assert.equal(await dragFile(), true);
      await page.keyboard.press('Home');
      assert.equal(await focused(), 'chat-tab');
      assert.equal(await page.locator('#btn-composer-tools').isEnabled(), true);
      assert.equal(await dragFile(), false);
    } finally {
      await probe.evaluate(pending => {
        H.api.conversation = pending.original;
        if (!pending.opened) pending.release?.();
      });
      await probe.dispose();
    }
  });

  for (const [scenario, target, expected] of [
    ['after switching conversations', 'record', 'record'],
    ['after reopening the same conversation', 'active', 'active'],
    ['for the current conversation', null, null],
  ]) {
    await t.test('refresh 404 ' + scenario, async () => {
      const isolated = await workbenchPage();
      try {
        await isolated.evaluate(() => H.actions.open('active'));
        const refresh = await isolated.evaluateHandle(() => {
          const pending = { finished: false };
          H.api.rewindPreview = async () => ({ files: [], omissions: [], conflicts: [], revision: 1 });
          H.confirm = async () => true;
          H.api.undo = async () => {
            // Arm only the refresh immediately following this undo, leaving reconnects on the fixture API.
            const original = H.api.conversation;
            H.api.conversation = id => {
              H.api.conversation = original;
              pending.id = id;
              return new Promise((_, reject) => { pending.reject = reject; });
            };
            return { restored: [], conflicts: [] };
          };
          void H.actions.undo({ id: 'fixture-turn' }).then(() => { pending.finished = true; });
          return pending;
        });
        await isolated.waitForFunction(pending => Boolean(pending.reject), refresh);
        assert.equal(await refresh.evaluate(pending => pending.id), 'active');
        if (target) await isolated.evaluate(id => H.actions.open(id), target);
        assert.equal(await isolated.evaluate(() => H.state.currentId), target ?? 'active');
        await refresh.evaluate(pending => pending.reject(new H.ApiError(404, 'fixture conversation missing')));
        await isolated.waitForFunction(pending => pending.finished, refresh);
        assert.deepEqual(await isolated.evaluate(() => [H.state.currentId, localStorage.getItem('zh.v2.current')]),
          [expected, expected]);
      } finally {
        await isolated.close();
      }
    });
  }
});
