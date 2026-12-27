/* Check that the General settings switches use the real settings endpoint and recover from failed writes. */
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { createEventBus, featureEnabled, loadSettings } from '../../src/chat/store.ts';
import { localChromium } from '../../src/workbench/preview-chromium.ts';
import { startWorkbench } from '../../src/workbench/server.ts';
import { tmpRoot } from '../helpers/platform.ts';
import { requirePlaywrightRoot } from './playwright-root.mjs';

const flags = [
  ['planGate', '计划审批', '对话与运行'],
  ['clarifyButtons', '定向澄清', '对话与运行'],
  ['promptCacheLayers', '提示词缓存分层', '上下文'],
];
const settingsPath = '/api/chat/settings';

/** Match only the settings write made by the switch under test. */
function isSettingsWrite(request) {
  return request.method() === 'POST' && new URL(request.url()).pathname === settingsPath;
}

/** Verify the real settings route receives and persists exactly the chosen feature flag. */
async function saveSwitch(page, control, key, value, runtime) {
  const response = page.waitForResponse(result => isSettingsWrite(result.request()));
  await control.press('Space');
  const saved = await response;
  assert.equal(saved.ok(), true);
  assert.deepEqual(saved.request().postDataJSON(), { features: { [key]: value } });
  assert.equal(loadSettings(runtime).get().features[key], value);
  assert.equal(await control.isChecked(), value);
}

test('general feature switches default off, recover from network failures, and persist independently', async () => {
  const testRoot = realpathSync(tmpRoot);
  const scratch = mkdtempSync(join(testRoot, 'general-features-'));
  const runtime = join(scratch, 'runtime');
  const bus = createEventBus();
  const settings = loadSettings(runtime, bus);
  let browser, board;
  try {
    board = await startWorkbench({}, { port: 0, chat: {
      engine: { listConversations: () => [] },
      bus, settings, models: { list: () => [] }, skills: { list: () => [] },
    } });
    const tools = requirePlaywrightRoot();
    const { chromium } = await import(pathToFileURL(join(tools, 'playwright/node_modules/playwright/index.mjs')));
    browser = await chromium.launch({ executablePath: localChromium() });
    const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
    page.setDefaultTimeout(5000);
    const origin = new URL(board.url).origin;
    await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.goto(board.url);
    await page.locator('#conn.open').waitFor();
    await page.locator('#btn-font').click();
    const exact=page.locator('.type-exact');
    await exact.waitFor();
    assert.equal(await exact.locator('option').count(),10);
    assert.equal(await exact.evaluate(el=>document.activeElement===el),true);
    // Exercise the shipped renderer and settings route, including a rejected write.
    const slider = page.getByRole('slider', {name:'界面字号'});
    const sizeIs = async n => {
      await page.waitForFunction(n=>H.state.settings.fontSize===n &&
        document.documentElement.style.getPropertyValue('--ui-font-size')===n+'px',n);
      assert.equal(await slider.inputValue(),String(n));
      assert.equal(await exact.inputValue(),String(n));
      assert.equal(loadSettings(runtime).get().fontSize,n);
    };
    await page.fill('.set-search','字体大小');
    assert.equal(await page.locator('.set-nav-empty').count(),0);
    await sizeIs(14);
    await exact.selectOption('17');
    await sizeIs(17);
    assert.equal(await page.locator('.type-reading').evaluate(el=>getComputedStyle(el).fontSize),'17px');
    await page.locator('.type-presets [data-size="12"]').click();
    await sizeIs(12);
    await slider.press('ArrowRight');
    await sizeIs(13);
    await page.route('**/api/chat/settings',route=>route.abort(),{times:1});
    const rejected=page.waitForEvent('requestfailed',{predicate:isSettingsWrite});
    await page.getByRole('button',{name:'增大字号'}).click();
    await rejected;
    await page.waitForFunction(()=>document.querySelector('.type-control input').value==='13');
    await sizeIs(13);
    await slider.press('Home');
    await sizeIs(11);
    assert.ok(await page.getByRole('button',{name:'减小字号'}).isDisabled());
    await slider.press('End');
    await sizeIs(20);
    assert.ok(await page.getByRole('button',{name:'增大字号'}).isDisabled());
    await page.reload();
    await page.locator('#conn.open').waitFor();
    await page.locator('#btn-settings').click();
    await sizeIs(20);
    await page.getByRole('button',{name:'恢复默认字号'}).click();
    await sizeIs(14);
    const controls = flags.map(([, name, group]) => page.locator('.set-card')
      .filter({ has: page.getByRole('heading', { name: group, exact: true }) })
      .getByRole('switch', { name, exact: true }));
    for (const [index, [key]] of flags.entries()) {
      await controls[index].waitFor();
      assert.equal(await controls[index].isChecked(), false, key);
      assert.equal(featureEnabled(settings.get(), key), false, key);
    }

    const confirmed = [false, false, false];
    for (const [index, [key]] of flags.entries()) {
      const control = controls[index];
      await page.route(`**${settingsPath}`, route => route.abort(), { times: 1 });
      const failing = page.waitForEvent('requestfailed', { predicate: isSettingsWrite });
      await control.press('Space');
      assert.deepEqual((await failing).postDataJSON(), { features: { [key]: true } });
      await control.and(page.locator(':not(:checked)')).waitFor();
      assert.equal(featureEnabled(settings.get(), key), false, key);
      assert.equal(await control.evaluate(el => el === document.activeElement), true);

      await saveSwitch(page, control, key, true, runtime);
      confirmed[index] = true;
      assert.deepEqual(flags.map(([flag]) => settings.get().features[flag]), confirmed);
    }

    await page.reload();
    await page.locator('#conn.open').waitFor();
    await page.locator('#btn-settings').click();
    for (const [index, [key]] of flags.entries()) {
      assert.equal(await controls[index].isChecked(), true, key);
      await saveSwitch(page, controls[index], key, false, runtime);
    }
    assert.deepEqual(flags.map(([key]) => loadSettings(runtime).get().features[key]), [false, false, false]);
  } finally {
    try {
      try { await browser?.close(); }
      finally { await board?.close(); }
    } finally {
      assert.equal(dirname(realpathSync(scratch)), testRoot);
      rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
    }
  }
});
