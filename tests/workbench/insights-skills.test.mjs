import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { requirePlaywrightRoot } from './playwright-root.mjs';
import { localChromium } from '../../src/workbench/preview-chromium.ts';

const asset = name => fileURLToPath(new URL(`../../workbench/${name}`, import.meta.url));

test('skill usage and agent guidance in Chromium', async t => {
  const { chromium } = await import(pathToFileURL(join(requirePlaywrightRoot(), 'playwright/node_modules/playwright/index.mjs')));
  const browser = await chromium.launch({ executablePath: localChromium() });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 420, height: 700 } });
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  page.setDefaultTimeout(3000);
  await page.setContent('<main id="insights-view" hidden></main>');
  for (const name of ['tokens.css', 'components.css', 'insights.css']) await page.addStyleTag({ path: asset(name) });
  await page.evaluate(() => {
    const skill = (name, source, period, usefulness) => ({
      name, source, period, calls: usefulness === null ? 0 : 2, activations: 3, usefulness,
      lastUsedAt: new Date().toISOString(), conversations: 1, useful: usefulness === 0 ? 0 : 1, useless: 1,
    });
    const data = {
      days: 30,
      skills: [skill('skill10', 'external', 3, 0.5), skill('skill2', 'external', 2, 0), skill('automatic', 'bundled', 5, null)],
      unused: [{ name: 'unused-bundled', source: 'bundled' }, { name: 'unused-user', source: 'runtime' }],
      mcp: [{ server: 'fixture', tools: ['test-tool'], calls: 1, failures: 0, lastUsedAt: null }],
      totals: { mcpCalls: 1, mcpFailures: 0 },
    };
    window.pending = {};
    window.H = {
      state: { settings: {}, models: [], agents: [{ name: 'verify', description: '独立检查', source: 'built-in', enabledByDefault: true, modelHint: 'inherit', tools: ['read', 'grep'] }] },
      composer: { focus() {} },
      api: {
        insightsGet: (_id, query) => {
          const days = Number(new URLSearchParams(query).get('days'));
          if (days === 30) return Promise.resolve(data);
          return new Promise(resolve => { window.pending[days] = () => resolve({ ...data, days }); });
        },
        skillSettings: async () => ({ skills: [], budget: { mode: 'fits' }, archived: [] }),
      },
    };
  });
  for (const name of ['ui.js', 'insights.js', 'insights-skills.js', 'workspace.js']) {
    await page.addScriptTag({ path: asset(name) });
  }
  await page.evaluate(() => H.insights.show('skills'));
  const panel = page.getByRole('tabpanel');
  const table = panel.getByRole('table', { name: '有使用记录的技能' });
  const rowNames = () => table.getByRole('rowheader').allTextContents();
  const period = panel.getByRole('combobox', { name: '时段用量统计窗口' });
  await table.getByRole('button', { name: '近 30 天', exact: true }).waitFor();
  assert.equal(await table.getByRole('columnheader').filter({ hasText: /近.*天/ }).count(), 1);
  assert.deepEqual(await rowNames(), ['automatic', 'skill10', 'skill2']);
  assert.equal(await table.locator('tbody time').first().textContent(), '刚刚');
  assert.equal(await panel.getByRole('region', { name: '有使用记录的技能' }).evaluate(el => el.scrollWidth > el.clientWidth), true);

  const unused = panel.locator('.insights-skills-unused');
  await unused.locator('summary').press('Enter');
  assert.equal(await unused.getByText('unused-user', { exact: true }).isVisible(), true);
  assert.deepEqual(await unused.locator('h4').allTextContents(), ['内嵌（1）', '用户（1）']);
  assert.doesNotMatch(await unused.textContent(), /\[object HTML/);

  const usefulness = table.getByRole('button', { name: '有效率' });
  await usefulness.press('Enter');
  assert.deepEqual(await rowNames(), ['skill10', 'skill2', 'automatic']);
  assert.equal(await usefulness.evaluate(el => document.activeElement === el), true);
  assert.equal(await table.locator('th[aria-sort]').getAttribute('aria-sort'), 'descending');
  await usefulness.press('Space');
  assert.deepEqual(await rowNames(), ['skill2', 'skill10', 'automatic']);
  assert.equal(await table.locator('th[aria-sort]').count(), 1);
  assert.equal(await table.locator('th[aria-sort]').getAttribute('aria-sort'), 'ascending');

  await period.selectOption('7');
  await period.selectOption('90');
  await page.evaluate(() => { window.pending[90](); window.pending[7](); });
  await table.getByRole('button', { name: '近 90 天', exact: true }).waitFor();
  assert.equal(await table.getByRole('columnheader').filter({ hasText: /近.*天/ }).count(), 1);
  assert.equal(await unused.evaluate(el => el.open), true);
  await panel.getByRole('combobox', { name: '按来源筛选' }).selectOption('runtime');
  assert.equal(await table.isVisible(), false);
  assert.equal(await unused.getByText('unused-user', { exact: true }).isVisible(), true);
  assert.equal(await unused.getByText('unused-bundled', { exact: true }).count(), 0);
  assert.equal(await panel.getByRole('table', { name: /MCP/ }).isVisible(), true);
  await panel.getByText('技能如何使用，数据如何统计？').click();
  assert.equal(await panel.getByText(/调用计入 skill_view/).isVisible(), true);

  await page.evaluate(() => H.settings.open('skills'));
  const settings = page.getByRole('dialog', { name: '设置' });
  await settings.getByRole('heading', { name: '技能如何运行' }).waitFor();
  assert.equal(await settings.getByText(/近 30 天触发数来自路由选中记录/).isVisible(), true);
  await settings.getByRole('button', { name: '子代理', exact: true }).click();
  await settings.getByRole('heading', { name: '子代理如何运行' }).waitFor();
  assert.equal(await settings.getByText(/主模型通过 Agent 工具/).isVisible(), true);
  assert.equal(await settings.getByText(/定义中的工具：read、grep/).isVisible(), true);
  assert.deepEqual(pageErrors, []);
});
