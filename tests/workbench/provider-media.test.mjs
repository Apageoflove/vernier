import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { requirePlaywrightRoot } from './playwright-root.mjs';
import { localChromium } from '../../src/workbench/preview-chromium.ts';
import { startWorkbench } from '../../src/workbench/server.ts';

test('provider endpoint consent and multi-video composer limits', async t => {
  const chat = { engine: { listConversations: () => [] }, settings: { get: () => ({ bot: { channels: [] } }) },
    models: { list: () => [] }, skills: { list: () => [] }, bus: { since: () => [], subscribe: () => () => {} } };
  const board = await startWorkbench({}, { port: 0, chat });
  t.after(() => board.close());
  const { chromium } = await import(pathToFileURL(join(requirePlaywrightRoot(), 'playwright/node_modules/playwright/index.mjs')));
  const browser = await chromium.launch({ executablePath: localChromium(),
    args:['--disable-background-networking','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  // Run the real media editor with the isolated bundle even while the shared workbench is rebuilding.
  await page.route('**/*',route=>{
    const url = new URL(route.request().url());
    if(url.origin!==new URL(board.url).origin)return route.abort();
    const isolated = process.env.HARNESS_ALIGNMENT_WORKBENCH;
    if(isolated && /^\/(?:workspace|presentation)\.(?:js|css)$/.test(url.pathname))
      return route.fulfill({path:join(isolated,url.pathname.slice(1))});
    return route.continue();
  });
  await page.goto(board.url);
  await page.waitForFunction(() => window.H?.state.settings);

  await t.test('accepting a suggested address clears consent in the submitted provider draft', async () => {
    await page.evaluate(() => {
      H.api.providers = async () => ({ providers: [], templates: [] });
      H.api.checkProvider = async draft => {
        window.checkedDraft = draft;
        return { ok: false, summary: '检查', steps: [], suggestion: { baseUrl: 'https://example.test/v1', reason: '版本路径' } };
      };
      H.settings.open('models');
    });
    await page.getByRole('button', { name: '添加服务商' }).click();
    const address = page.locator('.provider-base');
    const consent = page.getByLabel(/此端点支持/);
    const check = page.getByRole('button', { name: '测试连接', exact: true });
    await address.fill('https://example.test');
    await consent.check();
    await check.click();
    await page.getByRole('button', { name: '使用这个地址' }).click();
    assert.equal(await consent.isChecked(), false);
    await check.click();
    await page.waitForFunction(() => window.checkedDraft.baseUrl === 'https://example.test/v1');
    assert.equal(await page.evaluate(() => window.checkedDraft.nativeVideo), false);
    await consent.check();
    await check.click();
    assert.equal(await page.evaluate(() => window.checkedDraft.nativeVideo), true);
    await address.fill('https://another.test');
    assert.equal(await consent.isChecked(), false);
    await page.evaluate(() => H.settings.close());
  });

  await t.test('21 pictures stay editable and all 20 remaining pictures reach send', async () => {
    // An unsaved provider draft can keep the settings dialog above the editor.
    const settings = page.getByRole('dialog',{name:'设置',exact:true});
    if (await settings.isVisible()) {
      const confirmation=page.waitForEvent('dialog');
      const closing=page.keyboard.press('Escape');
      const prompt=await confirmation;
      assert.equal(prompt.type(),'confirm');
      assert.match(prompt.message(),/放弃修改/);
      await prompt.accept();
      await closing;
    }
    await settings.waitFor({state:'hidden'});
    await page.evaluate(() => {
      window.harnessDesktop = { getPathForFile: file => `F:/fixtures/${file.name}` };
      H.attach.processVideo = async () => ({ durationSec: 80, frames: Array.from({ length: 8 }, (_, i) => ({ atSec: i, mime: 'image/jpeg', dataBase64: 'AAAA' })) });
      H.attach.processImage = async () => ({ mime: 'image/png', dataBase64: 'AAAA', width: 1, height: 1 });
      window.sent = [];
      H.actions.send = async (_text, attachments) => window.sent.push(attachments);
    });
    const names = ['first.webm', 'second.webm', '1.png', '2.png', '3.png', '4.png', '5.png', 'notes.txt'];
    await page.locator('#file-input').setInputFiles(names.map(name => ({ name, mimeType: name.endsWith('webm') ? 'video/webm' : name.endsWith('png') ? 'image/png' : 'text/plain', buffer: Buffer.from('test') })));
    const bar = page.locator('#attach-bar');
    await bar.getByText(/共 21 张，上限为 20 张/).waitFor();
    assert.equal(await page.locator('#btn-send').isDisabled(), true);
    await page.locator('#input').press('Enter');
    assert.equal(await page.evaluate(() => window.sent.length), 0);
    assert.equal(await page.locator('#attachments [data-att-id]').count(), 8);
    await page.getByRole('button', { name: '移除 5.png', exact: true }).click();
    assert.equal(await bar.isHidden(), true);
    await page.locator('#btn-send').click();
    const [attachments] = await page.evaluate(() => window.sent);
    assert.deepEqual(attachments.filter(a => a.kind === 'video').map(a => a.frames.length), [8, 8]);
    assert.deepEqual(attachments.filter(a => a.kind === 'image').map(a => a.name), names.slice(2, 6));
    assert.equal(attachments.at(-1).path, 'F:/fixtures/notes.txt');
  });
});
