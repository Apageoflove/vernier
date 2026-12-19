import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { requirePlaywrightRoot } from './playwright-root.mjs';
import { localChromium } from '../../src/workbench/preview-chromium.ts';

const asset = name => fileURLToPath(new URL(`../../workbench/${name}`, import.meta.url));

test('the effective project rule card shows the selected file and never the rule text', async t => {
  const { chromium } = await import(pathToFileURL(join(requirePlaywrightRoot(), 'playwright/node_modules/playwright/index.mjs')));
  const browser = await chromium.launch({ executablePath: localChromium() });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  page.setDefaultTimeout(3000);
  await page.setContent('<main id="insights-view" hidden></main>');
  for (const name of ['tokens.css', 'components.css', 'insights.css']) await page.addStyleTag({ path: asset(name) });
  await page.evaluate(() => {
    window.H = {
      state: { settings: {}, models: [], agents: [] },
      composer: { focus() {}, dismissPopups() {} },
      api: { insightsGet: async id => ({ rules: [], projectRules: [
        { project: '/work/agents-first', name: 'AGENTS.md', candidates: ['AGENTS.md', 'CLAUDE.md'], digest: 'sha256:aaa',
          bytes: 20480 + 512, loadedBytes: 20480 + 40, limit: 20480, truncated: true, updatedAt: '2026-06-08T04:00:00.000Z' },
        { project: '/work/claude-fallback', name: 'CLAUDE.md', candidates: ['AGENTS.md', 'CLAUDE.md'], digest: 'sha256:bbb',
          bytes: 120, loadedBytes: 120, limit: 20480, truncated: false, updatedAt: '2026-06-08T04:00:00.000Z' },
        { project: '/work/no-rules', name: null, candidates: ['AGENTS.md', 'CLAUDE.md'], digest: null,
          bytes: null, loadedBytes: null, limit: null, truncated: false, updatedAt: null },
      ] }) },
    };
  });
  for (const name of ['ui.js', 'insights.js', 'insights-rules.js']) await page.addScriptTag({ path: asset(name) });
  await page.evaluate(() => H.insights.show('rules'));
  const panel = page.getByRole('tabpanel');
  const card = project => panel.locator(`[data-rules-scope="${project}"]`);
  await card('/work/agents-first').waitFor();

  assert.equal(await card('/work/agents-first').getByRole('heading', { name: '当前生效：AGENTS.md' }).isVisible(), true);
  assert.equal(await card('/work/agents-first').getByText('sha256:aaa', { exact: true }).isVisible(), true);
  assert.equal(await card('/work/agents-first').getByText(/超过 20\.0 KB，其余未加载/).isVisible(), true);
  assert.equal(await card('/work/agents-first').getByText('规则文件超过加载上限，模型只看到前面的部分。').isVisible(), true);
  assert.equal(await card('/work/claude-fallback').getByRole('heading', { name: '当前生效：CLAUDE.md' }).isVisible(), true);
  assert.equal(await card('/work/claude-fallback').getByText(/（完整）/).isVisible(), true);
  assert.equal(await card('/work/no-rules').getByRole('heading', { name: '当前生效：未找到规则' }).isVisible(), true);
  assert.equal(await card('/work/no-rules').getByText('AGENTS.md → CLAUDE.md', { exact: true }).isVisible(), true);
  assert.equal(await panel.getByRole('textbox', { name: '规则正文' }).count(), 0, 'no personal rule textarea is rendered without personal rules');
  assert.deepEqual(pageErrors, []);
});
