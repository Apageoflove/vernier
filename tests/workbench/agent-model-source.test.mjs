// Confirm durable model provenance and serialized role overrides in the real Svelte settings panel.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {messagePage} from './next-message-fixture.mjs';

test('subagent model provenance: label follows a saved override, restores after a failed save, and writes one at a time', async t => {
  const page=await messagePage(t,{scope:'Settings',prepare:()=>{
    const settings = { subagents: { enabled: true, maxParallel: 20, models: {}, agents: {}, verifyGate: true } };
    window.server = { models: {}, failNext: false, delay: 0, inFlight: 0, maxInFlight: 0, requests: [] };
    window.toasts = [];
    Object.assign(window.H, {
      state: { ...window.H.state,
        settings,
        models: [
          { id: 'fast/model', label: 'Fast', providerId: 'fixture', source: 'custom' },
          { id: 'other/model', label: 'Other', providerId: 'fixture', source: 'custom' },
        ],
        agents: [
          { name: 'explore', description: '搜索', source: 'built-in', tools: ['read'], enabledByDefault: true, modelHint: 'fast', model: 'inherit', modelSource: 'host' },
          { name: 'pinned', description: '固定', source: 'user', tools: ['read'], enabledByDefault: true, modelHint: 'inherit', model: 'role/model', modelSource: 'role' },
        ],
      },
      // The integrated workspace also synchronizes the composer after a settings write.
      current: () => null,
      running: () => false,
      project: () => window.H.state.draft.project,
      applyAppearance() {},
      toast: (text, level) => window.toasts.push({ text, level }),
      api: { ...window.H.api,
        async settings(patch) {
          const server = window.server;
          server.inFlight += 1;
          server.maxInFlight = Math.max(server.maxInFlight, server.inFlight);
          server.requests.push(JSON.parse(JSON.stringify(patch)));
          try {
            await new Promise(resolve => setTimeout(resolve, server.delay));
            if (server.failNext) { server.failNext = false; throw new Error('保存失败（夹具）'); }
            if (patch.subagents?.models) server.models = { ...patch.subagents.models };
            return { ...window.H.state.settings, subagents: { ...window.H.state.settings.subagents, models: { ...server.models } } };
          } finally { server.inFlight -= 1; }
        },
      },
    });
  }});
  const pageErrors=[];
  page.on('pageerror',error=>pageErrors.push(error.message));
  await page.evaluate(()=>H.settings.init());
  await page.evaluate(() => H.settings.open('agents'));
  const dialog = page.getByRole('dialog', { name: '设置' });
  await dialog.getByRole('heading', { name: '子代理列表' }).waitFor();
  const row = name => dialog.locator('.agent-row', { hasText: name });
  const source = name => row(name).locator('p', { hasText: '模型来源：' });
  const picker = name => row(name).getByRole('combobox', { name: '模型' });
  const snapshot = () => page.evaluate(() => ({
    inFlight: window.server.inFlight,
    requests: window.server.requests.length,
    serverModels: window.server.models,
    toasts: window.toasts,
    rows: [...document.querySelectorAll('.agent-row')].map(el => ({
      name: el.querySelector('.set-row-label')?.textContent ?? null,
      source: el.dataset.modelSource ?? null,
      value: el.querySelector('select')?.value ?? null,
      label: [...el.querySelectorAll('p')].map(p => p.textContent).find(text => text?.startsWith('模型来源：')) ?? null,
    })),
  }));
  const settled = async expected => {
    const deadline = Date.now() + 4000;
    let last = await snapshot();
    while (Date.now() < deadline) {
      last = await snapshot();
      const row = last.rows.find(entry => entry.name === expected.name);
      if (last.inFlight === 0 && last.requests >= expected.count && row?.source === expected.modelSource && row?.value === expected.value) return;
      await page.waitForTimeout(50);
    }
    assert.fail(`not settled: ${JSON.stringify({ expected, last })}`);
  };

  const inherit = '模型来源：跟随对话模型，未指定时使用宿主默认';
  assert.equal(await source('explore').textContent(), inherit);
  assert.equal(await row('explore').getAttribute('data-model-source'), 'inherit');
  assert.equal(await source('pinned').textContent(), '模型来源：角色定义固定');
  assert.equal(await picker('pinned').count(), 0, 'a role that pins its own model offers no override');

  // A saved override refreshes that row at once, without waiting for a section re-render.
  await picker('explore').selectOption('fast/model');
  await settled({ name: 'explore', value: 'fast/model', modelSource: 'settings', count: 1 });
  assert.equal(await source('explore').textContent(), '模型来源：此处覆盖生效');
  assert.deepEqual(await page.evaluate(() => window.server.models), { explore: 'fast/model' });

  // A failed write restores the confirmed settings instead of leaving the unsaved choice on screen.
  await page.evaluate(() => { window.server.failNext = true; });
  await picker('explore').selectOption('other/model');
  await page.waitForFunction(() => window.toasts.length === 1);
  await settled({ name: 'explore', value: 'fast/model', modelSource: 'settings', count: 2 });
  assert.equal(await source('explore').textContent(), '模型来源：此处覆盖生效');
  assert.deepEqual(await page.evaluate(() => window.server.models), { explore: 'fast/model' });
  assert.deepEqual(await page.evaluate(() => window.H.state.settings.subagents.models), { explore: 'fast/model' });
  assert.deepEqual(await page.evaluate(() => window.toasts.map(entry => entry.level)), ['error']);

  // Clearing the override returns the row to the inherited wording and removes the saved model.
  await picker('explore').selectOption('');
  await settled({ name: 'explore', value: '', modelSource: 'inherit', count: 3 });
  assert.equal(await source('explore').textContent(), inherit);
  assert.deepEqual(await page.evaluate(() => window.server.models), {});

  // Two quick changes are written one after the other, and the last accepted value stays on screen.
  await page.evaluate(() => {
    window.server.delay = 60;
    const select = [...document.querySelectorAll('.agent-row')].find(el => el.textContent.includes('explore')).querySelector('select');
    for (const value of ['fast/model', 'other/model']) {
      select.value = value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }
  });
  await settled({ name: 'explore', value: 'other/model', modelSource: 'settings', count: 5 });
  assert.equal(await page.evaluate(() => window.server.maxInFlight), 1);
  assert.deepEqual(await page.evaluate(() => window.server.models), { explore: 'other/model' });
  assert.deepEqual(await page.evaluate(() => window.H.state.settings.subagents.models), { explore: 'other/model' });
  assert.deepEqual(pageErrors, []);
});
