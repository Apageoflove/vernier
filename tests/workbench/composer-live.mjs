/**
 * Opt-in real Chromium check of the composer media flow against a running workbench (never part of offline regression).
 * Usage: node tests/workbench/composer-live.mjs  with
 *   WB_URL or WB_URL_FILE (a file containing the operator URL), SHOTS (screenshot dir), PROJECT (absolute project dir),
 *   optional VISION_MODEL and BLIND_MODEL (default auto/deepseek-v4.1-flash), REAL_SEND=1 to send to real models.
 */
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'file:///E:/agent/codex/harness/tools/playwright/node_modules/playwright/index.mjs';

const fixtures = new URL('../fixtures/', import.meta.url);
const fixtureDir = decodeURIComponent(fixtures.pathname.slice(1)).replace(/\//g, '\\');
const shots = process.env.SHOTS || 'F:/harness/tmp/composer-shots';
const project = process.env.PROJECT || 'F:\\harness\\tmp\\composer-project';
mkdirSync(shots, { recursive: true });
mkdirSync(project, { recursive: true });
const urlText = process.env.WB_URL || readFileSync(process.env.WB_URL_FILE, 'utf8');
const url = /http:\/\/127\.0\.0\.1:\d+\/#key=[\w-]+/.exec(urlText)?.[0];
if (!url) throw new Error('no workbench URL');
const b64 = (name) => readFileSync(new URL(name, fixtures)).toString('base64');
const webm = b64('clip-10s.webm');
const h264 = b64('clip-3s-h264.mp4');
const signPng = b64('sign.png');
const report = [];
const log = (step, detail = '') => { report.push(`${step}${detail ? ': ' + detail : ''}`); console.log(`- ${step}${detail ? ': ' + detail : ''}`); };

const browser = await chromium.launch({ executablePath: 'E:/agent/codex/harness/tools/browsers/chromium_headless_shell-1208/chrome-headless-shell-win64/chrome-headless-shell.exe', headless: true });
const errors = [];
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1 });
  page.setDefaultTimeout(15000);
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
  await page.addInitScript(({ dir }) => {
    window.__paths = {};
    // Stands in for the desktop preload: dropped fixtures resolve to their real files.
    window.harnessDesktop = { getPathForFile: (f) => window.__paths[f.name] || null };
    window.__fixtureDir = dir;
    /** Build Files in the page from {name, type, b64} or generated images {name, type, gen:{w, h, kind, text}}. */
    window.__makeFiles = async (specs) => {
    const out = [];
    for (const s of specs) {
      if (s.b64) { const bin = atob(s.b64); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); out.push(new File([u], s.name, { type: s.type })); continue; }
      const c = document.createElement('canvas'); c.width = s.gen.w; c.height = s.gen.h; const g = c.getContext('2d');
      if (s.gen.kind === 'noise') { const d = g.createImageData(c.width, c.height); for (let i = 0; i < d.data.length; i++) d.data[i] = (Math.random() * 255) | 0; g.putImageData(d, 0, 0); }
      else { g.fillStyle = '#ffffff'; g.fillRect(0, 0, c.width, c.height); g.fillStyle = '#d00000'; g.beginPath(); g.arc(c.width / 2, c.height / 2 - 40, Math.min(c.width, c.height) / 5, 0, 7); g.fill();
        g.fillStyle = '#000'; g.font = 'bold 64px sans-serif'; g.textAlign = 'center'; g.fillText(s.gen.text || 'HARNESS 42', c.width / 2, c.height - 60); }
      const blob = await new Promise((r) => c.toBlob(r, s.type, 0.95));
      out.push(new File([blob], s.name, { type: s.type }));
    }
    return out;
  };
    window.__sends = []; window.__blockSend = false;
    const orig = window.fetch;
    window.fetch = function (input, init) {
      const u = String((input && input.url) || input);
      if (/\/send$/.test(u)) {
        window.__sends.push(init && init.body ? JSON.parse(init.body) : null);
        if (window.__blockSend) return Promise.reject(new Error('测试拦截发送'));
      }
      return orig.apply(this, arguments);
    };
  }, { dir: fixtureDir });
  await page.goto(url);
  await page.waitForFunction(() => window.H && H.state && H.state.models && H.state.models.length > 0 && document.getElementById('input'));

  const models = await page.evaluate(() => H.state.models.map((m) => ({ id: m.id, vision: m.vision, video: !!m.video })));
  const banned = /claude|gpt|gemini/i;
  const visionModel = process.env.VISION_MODEL || (models.find((m) => m.vision && !banned.test(m.id) && /qwen|glm|kimi|minimax|vl/i.test(m.id)) || {}).id;
  const blindModel = process.env.BLIND_MODEL || 'auto/deepseek-v4.1-flash';
  const blindInfo = models.find((m) => m.id === blindModel);
  log('models', `${models.length} listed; vision candidates (non Claude/GPT/Gemini): ${models.filter((m) => m.vision && !banned.test(m.id)).map((m) => m.id).slice(0, 12).join(', ')}`);
  log('chosen', `vision=${visionModel}; blind=${blindModel} (catalog vision=${blindInfo && blindInfo.vision})`);
  const blindList = models.filter((m) => !m.vision && !banned.test(m.id));
  log('models without image input', blindList.map((m) => m.id).join(', '));
  // The gating steps need a model that really has no image input; use the requested one when Magpie lists it that way.
  const gateModel = process.env.GATE_MODEL || (blindInfo && !blindInfo.vision ? blindModel : (blindList[0] || {}).id);
  log('gating model', gateModel);
  assert.ok(visionModel, 'a vision model that is not Claude/GPT/Gemini');

  const setModel = (id) => page.evaluate(async (m) => { await H.actions.patchCurrent({ modelId: m }); H.composer.sync(); }, id);
  await page.evaluate((p) => { H.state.draft.project = p; H.composer.sync(); }, project);
  await setModel(visionModel);

  const drop = (specs) => page.evaluate(async ({ specs }) => {
    const files = await window.__makeFiles(specs);
    for (const s of specs) if (s.path) window.__paths[s.name] = s.path;
    const dt = new DataTransfer(); files.forEach((f) => dt.items.add(f));
    const center = document.getElementById('center');
    center.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }));
    const overlay = document.getElementById('composer-drop').textContent;
    center.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    return overlay;
  }, { specs });
  const paste = (specs, text) => page.evaluate(async ({ specs, text }) => {
    const files = await window.__makeFiles(specs);
    const dt = new DataTransfer(); files.forEach((f) => dt.items.add(f));
    if (text) dt.setData('text/plain', text);
    const input = document.getElementById('input'); input.focus();
    const e = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
    input.dispatchEvent(e);
    return e.defaultPrevented;
  }, { specs, text });
  const settled = () => page.waitForFunction(() => !document.querySelector('.att-processing'), null, { timeout: 30000 });
  const chips = () => page.evaluate(() => [...document.querySelectorAll('#attachments [data-att-id]')].map((el) => ({ cls: el.className, title: el.getAttribute('title') || '' })));
  const clear = () => page.evaluate(() => { let el; while ((el = document.querySelector('#attachments .att-x'))) el.click(); document.getElementById('input').value = ''; });
  const sends = () => page.evaluate(() => window.__sends.length);
  const shot = (name) => page.screenshot({ path: join(shots, name) });

  // 15: drop two images and a video with a vision model.
  const pngPath = join(fixtureDir, 'a.png');
  const overlay = await drop([{ name: 'a.png', type: 'image/png', gen: { w: 800, h: 600 }, path: pngPath }, { name: 'b.png', type: 'image/png', gen: { w: 640, h: 480 }, path: join(fixtureDir, 'b.png') },
    { name: 'clip-10s.webm', type: 'video/webm', b64: webm, path: join(fixtureDir, 'clip-10s.webm') }]);
  await settled();
  let c = await chips();
  assert.equal(c.filter((x) => /att-media/.test(x.cls)).length, 3, JSON.stringify(c));
  const vchip = c.find((x) => /att-video/.test(x.cls));
  assert.ok(vchip && /0:10/.test(vchip.title) && /4 张关键帧/.test(vchip.title), vchip && vchip.title);
  log('drop with vision model', `overlay "${overlay}"; 3 media chips; video chip "${vchip.title}"`);
  await shot('01-drop-vision.png');

  // Preview with arrow keys, then keyboard removal.
  await page.locator('#attachments [data-att-id]').first().click();
  await page.waitForSelector('.lightbox');
  const c1 = await page.textContent('.lightbox-count');
  await page.keyboard.press('ArrowRight'); await page.keyboard.press('ArrowRight');
  const c3 = await page.textContent('.lightbox-count');
  const frames = await page.locator('.lightbox-frame').count();
  await shot('02-lightbox-video.png');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.lightbox').count(), 0);
  log('lightbox', `${c1} → ${c3} with →→; ${frames} keyframes shown; Esc closes`);
  assert.equal(c1, '1 / 3'); assert.equal(c3, '3 / 3'); assert.equal(frames, 4);

  // 18: switch to the blind model, send is held back and the bar takes focus.
  const blindReally = !!gateModel;
  if (blindReally) {
    await setModel(gateModel);
    await page.waitForSelector('#attach-bar:not([hidden])');
    c = await chips();
    assert.equal(c.filter((x) => /att-blocked/.test(x.cls)).length, 3);
    await page.fill('#input', '看看');
    const before = await sends();
    await page.press('#input', 'Enter');
    await page.waitForTimeout(200);
    assert.equal(await sends(), before, 'no request while media would be dropped');
    const focused = await page.evaluate(() => document.activeElement && document.activeElement.closest('#attach-bar') ? document.activeElement.textContent : null);
    assert.equal(focused, '改为路径引用');
    log('model change after attaching', `3 chips warned, Enter blocked, focus on "${focused}"; bar: ${await page.textContent('#attach-bar .att-bar-text')}`);
    await shot('03-blocked-after-switch.png');
    await page.click('#attach-bar button:has-text("改为路径引用")');
    c = await chips();
    assert.equal(c.filter((x) => /att-file/.test(x.cls)).length, 3);
    assert.ok(await page.isHidden('#attach-bar'));
    log('改为路径引用', c.map((x) => x.title).join(' | '));
    await clear();

    // 17: dropping an image on the blind model asks first; a pasted screenshot can only switch models.
    await drop([{ name: 'a.png', type: 'image/png', gen: { w: 800, h: 600 }, path: pngPath }]);
    await page.waitForSelector('#attach-bar:not([hidden])');
    assert.equal((await chips()).length, 0, 'nothing attached before a decision');
    const buttons = await page.locator('#attach-bar button').allTextContents();
    assert.deepEqual(buttons, ['作为路径引用', '换模型…', '取消']);
    log('drop on blind model', `bar "${await page.textContent('#attach-bar .att-bar-text')}" buttons ${buttons.join('/')}`);
    await shot('04-drop-blind-bar.png');
    await page.click('#attach-bar button:has-text("取消")');
    assert.ok(await page.isHidden('#attach-bar'));
    await paste([{ name: 'image.png', type: 'image/png', gen: { w: 500, h: 300 } }]);
    await page.waitForSelector('#attach-bar:not([hidden])');
    assert.deepEqual(await page.locator('#attach-bar button').allTextContents(), ['换模型…', '取消']);
    await page.click('#attach-bar button:has-text("换模型")');
    await page.waitForSelector('.model-pop .model-hint');
    await page.fill('.model-pop .pop-search', visionModel);
    await page.locator('.model-pop .model-row').filter({ hasText: visionModel }).first().click();
    await page.waitForFunction(() => document.querySelectorAll('#attachments .att-media').length === 1);
    await settled();
    const pastedTitle = (await chips())[0].title;
    assert.match(pastedTitle, /粘贴的图片 \d{4}-\d{2}-\d{2} \d{2}\.\d{2}\.\d{2}\.png/);
    log('换模型 with a pending screenshot', `auto-attached after switching: "${pastedTitle}"`);
    await clear();
  } else {
    log('gating', 'skipped: no model without image input is listed');
    await clear();
  }
  await setModel(visionModel);

  // 16: paste images; with text the default paste is kept.
  for (let i = 0; i < 3; i++) await paste([{ name: 'image.png', type: 'image/png', gen: { w: 300 + i, h: 200 } }]);
  await settled();
  assert.equal((await chips()).length, 3, 'three pastes in a row give three chips');
  const prevented = await paste([{ name: 'image.png', type: 'image/png', gen: { w: 310, h: 200 } }], '一段文字');
  await settled();
  assert.equal(prevented, false, 'text in the clipboard still pastes');
  assert.equal(await page.inputValue('#input'), '', 'image-only pastes insert no text');
  log('paste', `3 consecutive pastes → 3 chips; mixed text+image paste not prevented, 4 chips`);

  // 21: keyboard.
  await page.focus('#input');
  await page.keyboard.press('Backspace');
  let active = await page.evaluate(() => [...document.querySelectorAll('#attachments [data-att-id]')].indexOf(document.activeElement));
  assert.equal(active, 3, 'Backspace in an empty input focuses the last chip');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Delete');
  active = await page.evaluate(() => [...document.querySelectorAll('#attachments [data-att-id]')].indexOf(document.activeElement));
  assert.equal((await chips()).length, 3);
  assert.equal(active, 2, 'focus moves to the right neighbour after Delete');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.lightbox');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'input', 'Esc closes the preview, then returns to the input');
  log('keyboard', 'Backspace→last chip, ←, Delete (focus right), Enter preview, Esc, Esc→input');
  await clear();

  // 22: IME.
  await page.evaluate(() => { window.__blockSend = true; window.__sends.length = 0; });
  await page.fill('#input', '你好');
  const imeSends = await page.evaluate(async () => {
    const input = document.getElementById('input');
    const key = (o) => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...o }));
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    key({ isComposing: true, keyCode: 13 });
    input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }));
    key({ keyCode: 229 });
    key({ keyCode: 13 });
    const during = window.__sends.length;
    await new Promise((r) => setTimeout(r, 60));
    key({ keyCode: 13 });
    await new Promise((r) => setTimeout(r, 50));
    return { during, after: window.__sends.length };
  });
  assert.deepEqual(imeSends, { during: 0, after: 1 });
  log('IME', 'Enter while composing, keyCode 229 and an Enter within 30ms of compositionend do not send; a later Enter does');
  await page.evaluate(() => { document.getElementById('input').value = ''; window.__sends.length = 0; });

  // 19: compression of a large photo.
  await drop([{ name: 'photo.jpg', type: 'image/jpeg', gen: { w: 4000, h: 3000, kind: 'noise' } }]);
  await settled();
  await page.fill('#input', '压缩');
  await page.press('#input', 'Enter');
  await page.waitForFunction(() => window.__sends.length === 1);
  const sent = await page.evaluate(() => window.__sends[0].attachments[0]);
  assert.ok(sent.width <= 2000 && sent.height <= 2000, `${sent.width}x${sent.height}`);
  assert.ok(sent.dataBase64.length <= 1.5 * 1024 * 1024, String(sent.dataBase64.length));
  log('compression', `4000×3000 noise JPEG sent as ${sent.width}×${sent.height} ${sent.mime}, base64 ${sent.dataBase64.length} chars`);
  await page.waitForTimeout(300);
  await clear();

  // 20: an undecodable video (H.264 in the headless shell) falls back to a path reference; WebM payload has 4 frames.
  await page.evaluate(() => { window.__sends.length = 0; });
  await drop([{ name: 'clip-3s-h264.mp4', type: 'video/mp4', b64: h264, path: join(fixtureDir, 'clip-3s-h264.mp4') }, { name: 'clip-10s.webm', type: 'video/webm', b64: webm, path: join(fixtureDir, 'clip-10s.webm') }]);
  await settled();
  c = await chips();
  log('video decode', c.map((x) => `${x.cls.split(' ')[1]}: ${x.title}`).join(' | '));
  await page.fill('#input', '视频');
  await page.press('#input', 'Enter');
  await page.waitForFunction(() => window.__sends.length === 1);
  const vids = await page.evaluate(() => window.__sends[0].attachments.map((a) => ({ kind: a.kind, frames: a.frames ? a.frames.length : null, path: a.path })));
  const webmSent = vids.find((a) => a.kind === 'video' && /webm$/.test(a.path));
  assert.ok(webmSent && webmSent.frames === 4, JSON.stringify(vids));
  log('video payload', JSON.stringify(vids));
  await page.waitForTimeout(300);
  await clear();
  const broken = Buffer.from('not a real video '.repeat(200)).toString('base64');
  await drop([{ name: 'broken.mp4', type: 'video/mp4', b64: broken, path: join(fixtureDir, 'broken.mp4') }]);
  await page.waitForFunction(() => document.querySelector('#attachments .att-file'), null, { timeout: 20000 });
  await settled();
  c = await chips();
  assert.equal(c.length, 1);
  assert.match(c[0].cls, /att-file/);
  log('undecodable video', `falls back to a path chip: ${c[0].title}; toast "${await page.textContent('.toast:last-child .toast-text')}"`);
  await shot('05-undecodable-video.png');
  await clear();
  await page.evaluate(() => { window.__blockSend = false; window.__sends.length = 0; });

  if (process.env.REAL_SEND === '1') {
    const waitTurn = async (n) => {
      try {
        await page.waitForFunction((k) => document.querySelectorAll('.turn.st-done, .turn.st-error, .turn.st-aborted').length >= k, n, { timeout: 150000 });
      } catch (e) {
        await shot('timeout.png');
        const state = await page.evaluate(() => ({ current: H.current() && H.current().id, turns: H.state.turns.map((t) => ({ status: t.status, blocks: t.blocks.map((b) => b.kind + ':' + String(b.text || b.message || '').slice(0, 120)) })),
          toasts: [...document.querySelectorAll('.toast-text')].map((t) => t.textContent), input: document.getElementById('input').value, chips: document.querySelectorAll('#attachments [data-att-id]').length }));
        console.log('TIMEOUT STATE', JSON.stringify(state));
        throw e;
      }
      return page.evaluate(() => { const t = [...document.querySelectorAll('.turn')].at(-1); return { status: t.className, answer: t.querySelector('.assistant').innerText.slice(0, 600) }; });
    };
    // Real vision send: an image with text plus the WebM keyframes.
    await page.evaluate(() => H.actions.newChat());
    await page.evaluate((p) => { H.state.draft.project = p; H.composer.sync(); }, project);
    await setModel(visionModel);
    await drop([{ name: 'sign.png', type: 'image/png', gen: { w: 900, h: 600, text: 'HARNESS 42' } }, { name: 'clip-10s.webm', type: 'video/webm', b64: webm, path: join(fixtureDir, 'clip-10s.webm') }]);
    await settled();
    await page.fill('#input', '第一张图片里写的是什么文字、画了什么颜色的形状？视频关键帧里大概是什么画面？请各用一句话回答。');
    await page.press('#input', 'Enter');
    const v = await waitTurn(1);
    log('real send (vision)', `${visionModel}: ${v.status} — ${v.answer.replace(/\s+/g, ' ')}`);
    await shot('06-real-vision.png');

    const sendSign = async (modelId, shotName, label) => {
      await page.evaluate(() => H.actions.newChat());
      await page.evaluate((p) => { H.state.draft.project = p; H.composer.sync(); }, project);
      await setModel(modelId);
      await drop([{ name: 'sign.png', type: 'image/png', b64: signPng, path: join(fixtureDir, 'sign.png') }]);
      const gated = await page.isVisible('#attach-bar:not([hidden])');
      if (gated) await page.click('#attach-bar button:has-text("作为路径引用")');
      await settled();
      await page.fill('#input', gated ? '我附上了一个文件，它是什么类型的文件？一句话回答，不要调用工具。' : '这张图片里主要有哪些颜色？一句话回答。');
      await page.press('#input', 'Enter');
      const b = await waitTurn(1);
      const att = await page.evaluate(() => (H.state.turns.at(-1) || {}).attachments.map((a) => ({ kind: a.kind, path: a.path, name: a.name })));
      const notices = await page.evaluate(() => [...document.querySelectorAll('.turn:last-child .blk.notice')].map((n) => n.innerText));
      log(label, `${modelId}: gated=${gated}; ${b.status}; attachments ${JSON.stringify(att)}; notices ${JSON.stringify(notices)} — ${b.answer.replace(/\s+/g, ' ')}`);
      await shot(shotName);
    };
    await sendSign(blindModel, '07-real-deepseek.png', 'real send (deepseek)');
    if (gateModel && gateModel !== blindModel) await sendSign(gateModel, '08-real-no-image-model.png', 'real send (no image input)');
  }
  assert.deepEqual(errors, [], 'no page errors');
  log('page errors', 'none');
} finally {
  await browser.close();
}
console.log('\nOK composer live check');
