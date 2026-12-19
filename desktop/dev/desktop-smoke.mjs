// Real end-to-end smoke of the *installed* desktop app: drives the Electron window over CDP with a real model.
// Env: EXE (app executable), DATA (its data root), BASE (scratch dir), MODEL, PW (playwright index.mjs URL), EXTRA_ARGS, PLATFORM_TRAY=1 to test hide-to-tray (Windows only).
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';

const MODEL = process.env.MODEL || 'auto/deepseek-v4.1-flash';
if (/claude|gpt|gemini/i.test(MODEL)) { console.error('测试禁止使用 Claude/GPT/Gemini 模型：' + MODEL); process.exit(2); }
const { chromium } = await import(process.env.PW || 'file:///E:/agent/codex/harness/tools/playwright/node_modules/playwright/index.mjs');
const EXE = process.env.EXE, DATA = process.env.DATA, BASE = process.env.BASE;
const project = `${BASE}/project`, shots = `${BASE}/shots`;
rmSync(project, { recursive: true, force: true });
for (const d of [project, shots]) mkdirSync(d, { recursive: true });
writeFileSync(`${project}/math.js`, "export function add(a, b) {\n  return a - b;\n}\n");
writeFileSync(`${project}/math.test.js`, "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from './math.js';\ntest('add', () => { assert.equal(add(2, 3), 5); });\n");
writeFileSync(`${project}/package.json`, '{"type":"module"}\n');
const desktopLog = `${DATA}/logs/desktop.log`;
const logLen = () => (existsSync(desktopLog) ? readFileSync(desktopLog, 'utf8').length : 0);
const logSince = (n) => (existsSync(desktopLog) ? readFileSync(desktopLog, 'utf8').slice(n) : '');
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail: String(detail).slice(0, 400) }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' :: ' + String(detail).slice(0, 400) : '')); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PORT = 9333;
const args = [`--remote-debugging-port=${PORT}`, ...(process.env.EXTRA_ARGS ? process.env.EXTRA_ARGS.split(' ') : [])];
const { openSync } = await import('node:fs');
const appOut = openSync(`${BASE}/app-stdio.log`, 'a');
const app = spawn(EXE, args, { detached: true, stdio: ['ignore', appOut, appOut], env: { ...process.env } });
app.unref();
let browser;
try {
  let ok = false;
  for (let i = 0; i < 60 && !ok; i++) { try { ok = (await fetch(`http://127.0.0.1:${PORT}/json/version`)).ok; } catch {} if (!ok) await sleep(500); }
  check('app started with CDP', ok);
  let ready = false;
  for (let i = 0; i < 120 && !ready; i++) { try { ready = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).some((t) => t.type === 'page' && /^http:\/\/127\.0\.0\.1:\d+\//.test(t.url)); } catch {} if (!ready) await sleep(500); }
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
  let page;
  for (let i = 0; i < 120 && !page; i++) {
    page = browser.contexts().flatMap((c) => c.pages()).find((p) => /^http:\/\/127\.0\.0\.1:\d+\//.test(p.url()));
    if (!page) await sleep(500);
  }
  check('window loaded backend workbench', !!page, page?.url().replace(/#key=.*/, '#key=…'));
  await page.waitForSelector('#input', { timeout: 30000 });
  const origin = new URL(page.url()).origin; const key = await page.evaluate(() => (typeof window.H?.key === 'function' ? window.H.key() : null));
  check('key not persisted to sessionStorage (desktop)', await page.evaluate(() => sessionStorage.getItem('capabilityKey') === null));
  check('capability key available', !!key);
  const api = async (path, body) => {
    const r = await fetch(origin + path, body === undefined ? { headers: { authorization: 'Bearer ' + key } } : { method: 'POST', headers: { authorization: 'Bearer ' + key, origin, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json(); if (!r.ok) throw new Error(path + ' ' + r.status + ' ' + JSON.stringify(j)); return j;
  };
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  check('desktop bridge present', await page.evaluate(() => !!(window.harnessDesktop && window.harnessDesktop.isDesktop)));
  const pageCdp = await page.context().newCDPSession(page);
  const { targetInfo } = await pageCdp.send('Target.getTargetInfo');
  const cdp = await browser.newBrowserCDPSession();
  let setState;
  try {
    const { windowId } = await cdp.send('Browser.getWindowForTarget', { targetId: targetInfo.targetId });
    await cdp.send('Browser.getWindowBounds', { windowId });
    setState = (windowState) => cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState } });
  } catch (e) {
    console.log('CDP window control unavailable, using hide-to-tray / relaunch');
    setState = async (st) => {
      if (process.platform === 'win32') {
        if (st === 'minimized') spawnSync('powershell.exe', ['-NoProfile', '-Command', 'Get-Process trutina | Where-Object MainWindowHandle -ne 0 | ForEach-Object { [void]$_.CloseMainWindow() }']);
        else spawn(EXE, [], { detached: true, stdio: 'ignore' }).unref();
      } else {
        if (st === 'minimized') {
          const ids = spawnSync('xdotool', ['search', '--onlyvisible', '--class', 'trutina'], { encoding: 'utf8' }).stdout.trim().split(/\s+/).filter(Boolean);
          console.log('xdotool windows: ' + ids.join(','));
          for (const id of ids) spawnSync('xdotool', ['windowminimize', id]);
          // Without a window manager nothing moves X focus away, so hand it to another client like a real desktop would.
          const other = spawnSync('xdotool', ['search', '--class', 'xeyes'], { encoding: 'utf8' }).stdout.trim().split(/\s+/)[0];
          if (other) spawnSync('xdotool', ['windowfocus', other]);
        }
        else spawn(EXE, process.env.EXTRA_ARGS ? process.env.EXTRA_ARGS.split(' ') : [], { detached: true, stdio: 'ignore' }).unref();
      }
      await sleep(1500);
    };
  }
  let autoApprove = true;
  const waitTurn = async (convId, count, ms = 300000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const { turns } = await api('/api/chat/conversations/' + encodeURIComponent(convId));
      const cur = turns[count - 1];
      for (const b of cur?.blocks ?? []) if (b.kind === 'approval' && b.decision === 'pending' && autoApprove) await api('/api/chat/approvals/' + encodeURIComponent(b.approvalId), { decision: 'allow' }).catch(() => {});
      if (turns.length >= count && cur.status !== 'running') return cur;
      await sleep(1500);
    }
    throw new Error('turn timeout');
  };
  if (process.env.PROBE_NOTIFY === '1') {
    const m0 = logLen();
    await setState('minimized');
    await sleep(1500);
    const focus = await page.evaluate(() => ({ hasFocus: document.hasFocus(), hidden: document.hidden, vis: document.visibilityState }));
    await page.evaluate(() => window.harnessDesktop.notify({ title: 'probe', body: 'probe', conversationId: 'probe' }));
    await sleep(1500);
    console.log('PROBE ' + JSON.stringify(focus) + ' log=' + JSON.stringify(logSince(m0)));
    await setState('normal');
  }
  const boot = await api('/api/chat/bootstrap');
  check('models from Magpie', boot.models.some((m) => m.id === MODEL), `${boot.models.length} models`);
  const conv = await api('/api/chat/conversations', { project, modelId: MODEL, permission: 'auto-edit' });
  const firstDocument = await page.evaluate(() => performance.timeOrigin);
  await page.reload();
  await page.waitForFunction(() => window.H?.state.connected);
  check('plain reload authenticates a new document', await page.evaluate(before => performance.timeOrigin !== before && !location.hash && !sessionStorage.getItem('capabilityKey'), firstDocument));
  const beforeF5 = await page.evaluate(() => performance.timeOrigin);
  await page.keyboard.press('F5');
  await page.waitForFunction(before => performance.timeOrigin !== before && window.H?.state.connected, beforeF5);
  await sleep(2500);
  page = browser.contexts().flatMap((c) => c.pages()).find((p) => /^http:\/\/127\.0\.0\.1:\d+\//.test(p.url())) || page;
  const reloaded = await page.waitForSelector('.conv', { timeout: 30000 }).then(() => true).catch(() => false);
  check('F5 reload keeps the session (key re-supplied by shell)', reloaded);
  await page.locator('.conv', { hasText: 'project' }).first().click().catch(async () => page.locator('.conv').first().click());
  await page.locator('#input').fill('math.js 里的 add 有 bug。请读取 math.js 和 math.test.js，修好 add，然后运行 node --test 确认通过。');
  let mark = logLen();
  await page.keyboard.press('Enter');
  await sleep(1500);
  await setState('minimized');
  const t1 = await waitTurn(conv.id, 1);
  await sleep(2500);
  check('turn1 done', t1.status === 'done', t1.status);
  check('math.js fixed on disk', /a\s*\+\s*b/.test(readFileSync(`${project}/math.js`, 'utf8')));
  check('shell ran tests', t1.blocks.some((b) => b.kind === 'tool' && /powershell|bash/.test(b.name) && /node/.test(JSON.stringify(b.args))), t1.blocks.filter((b) => b.kind === 'tool').map((b) => b.name + ':' + b.status).join(','));
  check('notification on turn done (window minimized)', /notification shown conversation=/.test(logSince(mark)), logSince(mark).trim().split('\n').slice(-3).join(' | '));
  await setState('normal'); await sleep(1000);
  await page.screenshot({ path: `${shots}/01-turn1.png` });
  check('UI change card', await page.locator('.change-card').count() > 0);
  const undo = await api('/api/chat/conversations/' + encodeURIComponent(conv.id) + '/undo', { turnId: t1.id });
  check('undo restores file', readFileSync(`${project}/math.js`, 'utf8').includes('a - b'), JSON.stringify(undo));
  await api('/api/chat/conversations/' + encodeURIComponent(conv.id) + '/update', { permission: 'ask' });
  autoApprove = false;
  await page.locator('#input').fill('在项目里新建文件 note.txt，内容写“你好”。');
  await page.keyboard.press('Enter');
  await sleep(1000);
  mark = logLen();
  await setState('minimized');
  let pending = false;
  for (let i = 0; i < 120 && !pending; i++) { const { turns } = await api('/api/chat/conversations/' + encodeURIComponent(conv.id)); pending = (turns[1]?.blocks ?? []).some((b) => b.kind === 'approval' && b.decision === 'pending'); if (!pending) await sleep(1500); }
  check('approval requested', pending);
  await sleep(3000);
  check('notification on approval', /notification shown/.test(logSince(mark)), logSince(mark).trim().split('\n').slice(-3).join(' | '));
  await setState('normal'); await sleep(800);
  const appr = await page.waitForSelector('.blk.approval.pending', { timeout: 20000 }).then(() => true).catch(() => false);
  check('approval card shown', appr);
  if (appr) { await page.screenshot({ path: `${shots}/02-approval.png` }); await page.locator('.blk.approval.pending .approval-actions button').first().click(); }
  autoApprove = true;
  const t2 = await waitTurn(conv.id, 2);
  check('turn2 done after approval', t2.status === 'done', t2.status);
  check('note.txt created', existsSync(`${project}/note.txt`));
  check('no page errors', errors.length === 0, errors.join(' | '));
  if (process.env.PLATFORM_TRAY === '1') {
    const ps = (c) => spawnSync('powershell.exe', ['-NoProfile', '-Command', c], { encoding: 'utf8' }).stdout.trim();
    ps("Get-Process trutina | Where-Object MainWindowHandle -ne 0 | ForEach-Object { [void]$_.CloseMainWindow() }");
    await sleep(2500);
    const alive = await api('/api/chat/bootstrap').then(() => true).catch(() => false);
    check('close window keeps backend running (tray)', alive);
    const visible = ps("@(Get-Process trutina | Where-Object MainWindowHandle -ne 0).Count");
    check('window hidden after close', visible === '0', 'visible windows=' + visible);
    spawn(EXE, [], { detached: true, stdio: 'ignore' }).unref();
    await sleep(2500);
    check('second launch re-shows window', ps("@(Get-Process trutina | Where-Object MainWindowHandle -ne 0).Count") !== '0');
  }
} catch (e) { check('fatal', false, e.stack); }
finally {
  try { await browser?.close(); } catch {}
  spawnSync(EXE, ['--quit', ...(process.env.EXTRA_ARGS ? process.env.EXTRA_ARGS.split(' ') : [])], { timeout: 20000 });
  await sleep(6000);
  writeFileSync(`${BASE}/results.json`, JSON.stringify({ results, desktopLog: logSince(0).slice(-3000) }, null, 1));
  console.log(`\n${results.filter((r) => r.ok).length}/${results.length} passed`);
  process.exit(results.every((r) => r.ok) ? 0 : 1);
}
