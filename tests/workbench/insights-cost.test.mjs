import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { requirePlaywrightRoot } from './playwright-root.mjs';
import { localChromium } from '../../src/workbench/preview-chromium.ts';

const asset = name => fileURLToPath(new URL(`../../workbench/${name}`, import.meta.url));

test('currency selection converts all summary cards and table costs in Chromium', async t => {
  const { chromium } = await import(pathToFileURL(join(requirePlaywrightRoot(), 'playwright/node_modules/playwright/index.mjs')));
  const browser = await chromium.launch({ executablePath: localChromium() });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true });
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  page.setDefaultTimeout(3000);
  await page.clock.setFixedTime(new Date('2026-06-08T04:00:00.000Z'));
  await page.setContent('<main id="insights-view" hidden></main>');
  await page.evaluate(() => {
    const cost = (currency, amount, estimated = false) => ({ currency, amount, estimated });
    const row = (date, key, costs) => ({ date, key, costs, input: 10, output: 5, cacheRead: 0,
      cacheWrite: 0, cacheHitRate: 0, turns: 1, unpricedSteps: 0, unpricedTurns: 0 });
    const rows = [
      row('2026-06-08', 'today', [cost('USD', 2), cost('CNY', 14), cost('USD', 0.5, true), cost('CNY', 3.5, true)]),
      row('2026-06-05', 'this week', [cost('USD', 1)]),
      row('2026-05-29', 'older', [cost('CNY', 14), cost('EUR', 3)]),
    ];
    window.costRequests = [];
    window.H = { api: { async insightsGet(id, query) {
      const params = new URLSearchParams(query);
      window.costRequests.push([id, params.get('currency')]);
      const exchangeRate = window.useFallback
        ? { cnyPerUsd: 7.2, date: null, source: 'fallback' }
        : { cnyPerUsd: 7, date: '2026-06-05', source: 'frankfurter' };
      return { exchangeRate, rows, days: Number(params.get('days')), timeZone: 'Asia/Shanghai', generatedAt: new Date().toISOString() };
    } } };
  });
  for (const name of ['ui.js', 'insights.js', 'insights-cost.js']) await page.addScriptTag({ path: asset(name) });
  await page.evaluate(() => H.insights.show('cost'));
  const panel = page.getByRole('tabpanel');
  const select = panel.getByRole('combobox', { name: '显示币种' });
  const table = panel.getByRole('table');
  const cardCosts = () => panel.locator('.insights-cost-big').allTextContents();
  const tableCosts = () => table.locator('tbody td:nth-child(8)').allTextContents();
  const waitForCost = text => table.getByRole('cell', { name: text, exact: true }).waitFor();

  await waitForCost('4.00 USD + 1.00 USD（估算）');
  assert.equal(await select.inputValue(), 'USD');
  assert.deepEqual(await cardCosts(), ['4.00 USD + 1.00 USD（估算）', '5.00 USD + 1.00 USD（估算）', '7.00 USD + 1.00 USD（估算） + 3.00 EUR']);
  assert.deepEqual(await tableCosts(), ['4.00 USD + 1.00 USD（估算）', '1.00 USD', '2.00 USD + 3.00 EUR']);
  assert.equal(await panel.getByText(/2026-06-05 Frankfurter 参考汇率.*其他币种保留原币种/).isVisible(), true);

  await select.selectOption('CNY');
  await waitForCost('28.00 CNY + 7.00 CNY（估算）');
  assert.deepEqual(await cardCosts(), ['28.00 CNY + 7.00 CNY（估算）', '35.00 CNY + 7.00 CNY（估算）', '49.00 CNY + 7.00 CNY（估算） + 3.00 EUR']);
  assert.deepEqual(await tableCosts(), ['28.00 CNY + 7.00 CNY（估算）', '7.00 CNY', '14.00 CNY + 3.00 EUR']);

  await page.evaluate(() => { window.useFallback = true; });
  await panel.getByRole('button', { name: '刷新', exact: true }).click();
  await waitForCost('28.40 CNY + 7.10 CNY（估算）');
  assert.deepEqual(await cardCosts(), ['28.40 CNY + 7.10 CNY（估算）', '35.60 CNY + 7.10 CNY（估算）', '49.60 CNY + 7.10 CNY（估算） + 3.00 EUR']);
  assert.deepEqual(await tableCosts(), ['28.40 CNY + 7.10 CNY（估算）', '7.20 CNY', '14.00 CNY + 3.00 EUR']);
  assert.equal(await panel.getByText(/1 USD = 7\.2 CNY，固定回退汇率/).isVisible(), true);
  assert.deepEqual(await page.evaluate(() => window.costRequests), [['cost', 'USD'], ['cost', 'CNY'], ['cost', 'CNY']]);
  assert.deepEqual(pageErrors, []);
});
