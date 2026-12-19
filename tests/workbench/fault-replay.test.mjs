/** Exercise the inert replay format and the classic workbench control without a server. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { browserRuntime } from '../helpers/browser-runtime.ts';
import { tmpRoot } from '../helpers/platform.ts';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import { fauxAssistantMessage, fauxProvider } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';

const read = name => readFileSync(new URL('../../workbench/' + name, import.meta.url), 'utf8');
const canary = 'SECRET-金丝雀<img src="/exfil" onerror="alert(1)">';

/** Keep even the DOM, bridge and authenticated API inaccessible during offline verification. */
function offline() {
  const H = {};
  const touched = [];
  const trap = () => { touched.push(true); throw Error('unexpected I/O'); };
  Object.defineProperty(H, 'api', { get: trap });
  const window = { H, crypto, TextEncoder, fetch: trap };
  for (const name of ['document', 'harnessDesktop', 'localStorage', 'navigator']) {
    Object.defineProperty(window, name, { get: trap });
  }
  vm.runInNewContext(read('fault-replay.js'), { window, crypto, TextEncoder, fetch: trap });
  return { verify: H.faultReplay.verify, touched };
}

/** An independent writer models a pasted package, including a recomputed digest. */
function seal(body) {
  const sha256 = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  return JSON.stringify({ ...body, sha256 });
}

function sample() {
  return {
    version: 1, journalVersion: 0, exportBuild: null, runBuild: null, saved: 'error',
    events: [
      { ref: 'e1', parent: null, type: 'turn', status: 'running' },
      { ref: 'e2', parent: 'e1', type: 'manual' },
      { ref: 'e3', parent: 'e2', type: 'tool', status: 'denied', receipt: 1 },
      { ref: 'e4', parent: 'e3', type: 'turn', status: 'error' },
    ],
    missing: ['runBuild', 'exportBuild', 'policy'], unrecoverable: ['content', 'toolResults', 'externalEffects'],
  };
}

test('离线按版本和回执重算终态，区分一致、差异和缺事件，全程无外部调用', async () => {
  const { verify, touched } = offline();
  const data = sample();
  const match = await verify(seal(data));
  assert.equal(match.match, true);
  assert.equal(match.replayed, 'error');
  assert.equal(match.receipts, 1);
  assert.equal((await verify(seal({ ...data, saved: 'done' }))).match, false);
  data.events.pop();
  data.missing.push('end');
  assert.equal((await verify(seal(data))).match, null);
  const missingStart = sample();
  missingStart.events = [
    { ref: 'e1', parent: null, type: 'manual' },
    { ref: 'e2', parent: 'e1', type: 'turn', status: 'error' },
  ];
  missingStart.missing.push('start');
  assert.ok((await verify(seal(missingStart))).body.missing.includes('start'));
  assert.deepEqual(touched, []);
});

test('拒绝破损摘要、错版、重签乱序、额外字段、冒认运行构建、虚假回执与超限包', async () => {
  const { verify, touched } = offline();
  const text = seal(sample());
  for (const value of [text.replace('error', 'aborted'), '{', text.replace('{', '{"version":1,'),
    text + ' '.repeat(128 * 1024), text.replace('"manual"', JSON.stringify(canary))]) {
    await assert.rejects(verify(value));
  }
  for (const alter of [
    data => data.version++, data => data.journalVersion++, data => data.runBuild = 'a'.repeat(64),
    data => data.exportBuild = canary, data => data.events.reverse(), data => data.events[2].parent = 'e4',
    data => {
      data.events[0] = { ref: 'e1', parent: null, type: 'manual' };
      data.events[1] = { ref: 'e2', parent: 'e1', type: 'turn', status: 'running' };
    },
    data => data.events[2].receipt++, data => data.events[1].type = 'bot', data => data.events[2].name = canary,
    data => data.events[2].status = canary, data => data.extra = canary, data => data.missing.pop(),
    data => data.events.push(...Array(1025).fill(data.events[2])),
  ]) {
    const body = sample();
    alter(body);
    await assert.rejects(verify(seal(body)));
  }
  assert.deepEqual(touched, []);
});

/** Obtain a genuine journal from a truncated main turn, with no actual services or tools. */
async function truncated(t, runBuild) {
  const root = mkdtempSync(join(tmpRoot, 'fault-'));
  const runtime = join(root, 'runtime'), project = join(root, 'project');
  mkdirSync(project);
  const store = openChatStore(runtime), settings = defaultSettings();
  const bus = createEventBus({ runtime, db: store.db });
  const faux = fauxProvider({ provider: 'fixture', api: 'faux', tokensPerSecond: 100000,
    models: [{ id: 'offline', contextWindow: 128000 }] });
  const info = { id: 'fixture/offline', label: 'offline', providerId: 'fixture', source: 'custom',
    api: 'openai-completions', toolCall: true, reasoning: false, vision: false,
    contextWindow: 128000, maxOutputTokens: 4800, pricing: null };
  const models = {
    list: () => [info], get: id => id === info.id ? info : null, pick: () => info,
    register: async (rt, id) => {
      assert.equal(id, info.id);
      rt.registerNativeProvider(faux.provider);
      return rt.getModel('fixture', 'offline');
    },
  };
  const engine = createChatEngine({ runtime, store, bus, models, runBuild, settings: () => settings, extensions: [] });
  t.after(async () => { await engine.close(); store.db.close(); });
  const conv = engine.createConversation({ project, modelId: info.id });
  faux.setResponses([fauxAssistantMessage('春天的第一场' + canary.repeat(4), { stopReason: 'length' })]);
  const { turnId } = await engine.send(conv.id, { text: '写一段关于春天的短诗。' });
  await t.waitFor(() => assert.equal(engine.isBusy(conv.id), false), { timeout: 9000 });
  const turn = store.getTurn(turnId), rows = bus.replay(conv.id);
  const target = rows.filter(row => row.payload.turnId === turnId);
  assert.equal(faux.state.callCount, 1);
  assert.equal(turn.status, 'incomplete');
  assert.deepEqual(target.slice(0, 2).map(row => row.type), ['turn', 'turn_launched']);
  assert.equal(target[0].payload.status, 'running');
  assert.ok(target.some(row => row.type === 'block'));
  assert.ok(target.some(row => row.type === 'delta'));
  assert.equal(target.filter(row => row.type === 'turn').at(-1).payload.status, 'incomplete');
  return { conv, turn, rows };
}

/** Run the shipped API and scripts under CSP. Every request is fulfilled from memory or aborted. */
async function mount(t, data) {
  const { chromium, executablePath } = await browserRuntime();
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 340, height: 610 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(3000);
  const errors = [], calls = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('download', () => errors.push('download'));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  const styles = ['app.css', 'tokens.css', 'components.css', 'workspaces.css'];
  const html = '<!doctype html><html lang="zh-CN"><meta charset="UTF-8"><meta name="viewport" content="width=device-width">' +
    styles.map(name => '<link rel="stylesheet" href="/' + name + '">').join('') +
    '<script src="/api.js"></script><script src="/fault-replay.js"></script><body><div class="turn-why"></div></body>';
  await page.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url()), name = url.pathname.slice(1);
    if (url.origin === 'http://127.0.0.1:40210') {
      if (!name) return route.fulfill({ contentType: 'text/html', body: html, headers: {
        'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' blob: data:",
      } });
      if (styles.includes(name) || ['api.js', 'fault-replay.js'].includes(name)) {
        return route.fulfill({ contentType: name.endsWith('.js') ? 'text/javascript' : 'text/css', body: read(name) });
      }
      if (name === 'api/chat/replay') {
        calls.push([request.method(), request.headers().authorization, request.postDataJSON()]);
        return route.fulfill({ json: data.rows });
      }
    }
    errors.push('unexpected request');
    return route.abort();
  });
  await page.goto('http://127.0.0.1:40210/#key=test-only');
  await page.evaluate(({ conv, turn }) => {
    window.io = { builds: 0, clipboard: 0 };
    Object.defineProperty(navigator, 'clipboard', { value: { writeText() { io.clipboard++; } } });
    window.harnessDesktop = { isDesktop: true, buildInfo() {
      io.builds++;
      return { buildId: 'a'.repeat(64), shell: 'b'.repeat(64), backend: 'c'.repeat(64), renderer: 'd'.repeat(64) };
    } };
    Object.assign(H.state, { currentId: conv.id, connected: true, turns: [turn], projects: [{ path: conv.project }] });
    H.state.convs.set(conv.id, conv);
    document.querySelector('.turn-why').append(H.faultReplay.control(turn));
  }, { conv: data.conv, turn: data.turn });
  const button = name => page.getByRole('button', { name, exact: true });
  return { page, calls, errors, button };
}

test('真实主轮截断 → 鉴权账本 → 窄屏键盘预览 → 明确导出 → 本机回放', async t => {
  const previous = process.env.TRUTINA_BUILD_ID;
  process.env.TRUTINA_BUILD_ID = '9'.repeat(64);
  t.after(() => {
    if (previous === undefined) delete process.env.TRUTINA_BUILD_ID;
    else process.env.TRUTINA_BUILD_ID = previous;
  });
  const data = await truncated(t);
  const { page, calls, errors, button } = await mount(t, data);
  const dialog = page.getByRole('dialog');
  assert.deepEqual(calls, []);
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await button('导出 JSON').waitFor();
  assert.deepEqual(calls, [['POST', 'Bearer test-only', { session_id: data.conv.id }]]);
  const preview = await dialog.innerText();
  assert.match(preview, /保留.*事件/);
  assert.match(preview, /去除.*正文.*路径.*模型/);
  assert.match(preview, /导出构建.*aaaaaaaa/);
  assert.match(preview, /运行构建.*缺失/);
  assert.match(preview, /摘要.*签名/);
  assert.equal(await dialog.locator('textarea').count(), 0);
  await button('导出 JSON').press('Enter');
  const output = dialog.getByRole('textbox');
  assert.equal(await output.evaluate(el => el.readOnly), true);
  const text = await output.inputValue();
  const result = await offline().verify(text);
  assert.equal(result.match, true);
  assert.equal(result.replayed, 'incomplete');
  assert.ok(result.body.events.some(e => e.type === 'delta'));
  assert.ok(result.body.events.some(e => e.type === 'block'));
  assert.equal(result.body.exportBuild, 'a'.repeat(64));
  assert.equal(result.body.runBuild, null);
  assert.ok(!text.includes('9'.repeat(64)));
  for (const secret of [data.turn.id, data.conv.id, data.conv.project, data.turn.modelId, '金丝雀', '春天', 'test-only',
    ...data.rows.flatMap(row => [row.event_id, row.ts])]) assert.ok(!text.includes(secret));
  await button('全选').press('Enter');
  assert.equal(await output.evaluate(el => el.selectionEnd - el.selectionStart), text.length);
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth));
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => document.activeElement.textContent), '预览故障包');
  await button('离线回放').press('Enter');
  await dialog.getByRole('textbox').fill(text);
  await button('核对终态').press('Enter');
  await dialog.getByText(/终态一致/).waitFor();
  assert.match(await dialog.innerText(), /未完成/);
  assert.equal(calls.length, 1);
  assert.deepEqual(await page.evaluate(() => window.io), { builds: 1, clipboard: 0 });
  assert.deepEqual(errors, []);
});

test('真实主轮构建仅来自唯一手动启动，当前导出构建独立记录，重算摘要也不能替换来源', async t => {
  const runBuild = '1b'.repeat(32);
  const data = await truncated(t, runBuild);
  assert.equal(data.rows.find(row => row.type === 'turn_launched').payload.runBuild, runBuild);
  data.rows.find(row => row.type === 'turn').payload.runBuild = '9'.repeat(64);
  const { page, button, errors } = await mount(t, data);
  await button('预览故障包').click();
  await button('导出 JSON').click();
  const dialog = page.getByRole('dialog');
  assert.match(await dialog.innerText(), /运行构建.*1b1b1b1b/);
  assert.match(await dialog.innerText(), /导出构建.*aaaaaaaa/);
  const text = await dialog.getByRole('textbox').inputValue();
  const { verify } = offline();
  const { body, match } = await verify(text);
  assert.equal(match, true);
  assert.equal(body.runBuild, runBuild);
  assert.equal(body.exportBuild, 'a'.repeat(64));
  assert.ok(!body.missing.includes('runBuild'));
  assert.ok(!text.includes('9'.repeat(64)));
  await assert.rejects(verify(seal({ ...body, runBuild: body.exportBuild })));
  assert.deepEqual(errors, []);
});

/** Include legitimate non-target history, sequence gaps and private strings in every raw envelope. */
function history() {
  const conv = { id: randomUUID(), project: 'E:/PRIVATE/path', origin: 'user', archived: false };
  const turn = { id: randomUUID(), conversationId: conv.id, status: 'error' };
  const rows = [];
  function add(type, payload) {
    rows.push({ version: 0, seq: 7000 + rows.length * 3, session_id: conv.id, visibility: 'session', mode: 'coding',
      event_id: randomUUID(), parent_id: rows.at(-1)?.event_id ?? null, type, agent_id: canary, ts: '2026-12-12T01:02:03Z',
      payload: { turnId: turn.id, text: canary, path: conv.project, modelId: 'PRIVATE-model', ...payload } });
  }
  add('turn', { turnId: randomUUID(), status: 'done' });
  add('turn', { status: 'running' });
  add('turn_launched', { triggerKind: 'manual' });
  add('expert_routed', { mode: 'shadow', complexity: 'complex', calls: 0, dispatched: false, reason: canary });
  add('usage_step', { stage: 'main' });
  add('block', { kind: 'tool', name: canary, blockId: canary, status: 'denied' });
  add('turn', { status: 'error' });
  return { conv, turn, rows };
}

test('只保留目标轮的包内引用与可证策略。缺构建、缺上游、缺终态逐项明示', async t => {
  const data = history();
  data.rows.pop();
  data.rows[3].parent_id = randomUUID();
  const { page, button, errors } = await mount(t, data);
  await page.evaluate(() => { harnessDesktop.buildInfo = () => ({ buildId: 'f'.repeat(64), renderer: 'unverified' }); });
  await button('预览故障包').click();
  await button('导出 JSON').click();
  const dialog = page.getByRole('dialog'), preview = await dialog.innerText();
  assert.match(preview, /导出构建缺失/);
  assert.match(preview, /结束事件/);
  assert.match(preview, /上游事件/);
  assert.match(preview, /无法核对终态/);
  assert.match(preview, /观察.*复杂.*未派发/);
  const text = await dialog.getByRole('textbox').inputValue();
  assert.doesNotMatch(text + preview, /PRIVATE|金丝雀|SECRET|2026-12|700[0369]|ffffffff/);
  const result = await offline().verify(text);
  assert.equal(result.body.events.length, 5);
  assert.equal(result.body.events[0].parent, null);
  assert.equal(result.body.events[1].parent, 'e1');
  assert.equal(result.body.events.at(-1).receipt, 2);
  assert.equal(result.body.exportBuild, null);
  assert.equal(result.match, null);
  await dialog.getByText('状态与回执', { exact: true }).click();
  assert.match(await dialog.innerText(), /e5.*拒绝.*回执 2/);
  assert.deepEqual(errors, []);
});

test('历史混入、私有事件、非手动、缺启动、重复、反序、超限均给出可辨限制', async t => {
  const data = history(), original = data.rows;
  const { page, button, errors } = await mount(t, data);
  const dialog = page.getByRole('dialog');
  for (const [change, reason] of [
    [rows => rows[0].session_id = randomUUID(), /会话或可见范围/],
    [rows => rows[5].visibility = 'private', /会话或可见范围/],
    [rows => rows[2].payload.triggerKind = 'cron', /手动启动/],
    [rows => rows[2].payload.runBuild = 'F'.repeat(64), /运行构建/],
    [rows => rows[3].type = 'turn_launched', /手动启动/],
    [rows => rows[2].payload.turnId = randomUUID(), /手动启动/],
    [rows => rows[3].event_id = rows[1].event_id, /顺序或引用/],
    [rows => rows[3].parent_id = rows[5].event_id, /顺序或引用/],
    [rows => rows[3].seq = rows[1].seq, /顺序或引用/],
    [rows => {
      rows[1].type = 'turn_launched';
      rows[1].payload.triggerKind = 'manual';
      rows[2].type = 'turn';
      rows[2].payload.status = 'running';
    }, /启动顺序/],
    [rows => rows[1].version++, /版本/],
    [rows => rows[3].payload.mode = canary, /结构|策略/],
    [rows => rows.push(...Array.from({ length: 1025 }, (_, i) =>
      ({ ...rows[4], seq: 10000 + i, event_id: randomUUID() }))), /超过/],
  ]) {
    data.rows = structuredClone(original);
    change(data.rows);
    await button('预览故障包').click();
    await dialog.getByText(/无法导出/).waitFor();
    assert.match(await dialog.innerText(), reason);
    assert.doesNotMatch(await dialog.innerText(), /金丝雀/);
    assert.equal(await button('导出 JSON').count(), 0);
    await button('关闭').click();
  }
  assert.deepEqual(errors, []);
});

test('会话失效、归档、自动任务、无效轮次均不读账本，切走又切回也丢弃延迟响应', async t => {
  const data = history();
  const { page, button, calls, errors } = await mount(t, data);
  const dialog = page.getByRole('dialog');
  for (const kind of ['bot:test', 'cron:test', 'automation:test', 'archived', 'detached', 'offline', 'invalid']) {
    await page.evaluate(({ kind, data }) => {
      const { conv, turn } = data;
      if (kind.includes(':')) conv.origin = kind;
      if (kind === 'archived') conv.archived = true;
      if (kind === 'invalid') turn.id = 'old';
      H.state.convs.set(conv.id, conv);
      H.state.connected = kind !== 'offline';
      H.state.turns = kind === 'detached' ? [] : [turn];
      document.querySelector('.turn-why').replaceChildren(H.faultReplay.control(turn));
    }, { kind, data });
    await button('预览故障包').click();
    await dialog.getByText(/仅可预览/).waitFor();
    await button('关闭').click();
  }
  assert.deepEqual(calls, []);
  await page.evaluate(({ conv, turn }) => {
    H.state.turns = [turn];
    H.state.convs.set(conv.id, conv);
    document.querySelector('.turn-why').replaceChildren(H.faultReplay.control(turn));
    H.api.replay = () => new Promise(resolve => { window.complete = resolve; });
  }, data);
  await button('预览故障包').click();
  await page.evaluate(async ({ conv, rows }) => {
    H.state.currentId = 'other';
    H.state.currentId = conv.id;
    window.complete(rows);
    await new Promise(resolve => requestAnimationFrame(resolve));
  }, data);
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('textarea').count(), 0);
  assert.deepEqual(await page.evaluate(() => window.io), { builds: 0, clipboard: 0 });
  assert.deepEqual(errors, []);
});

test('粘贴仅校验，不加载、不回显、不执行。重算摘要也不能伪装终态一致', async t => {
  const { page, button, calls, errors } = await mount(t, history());
  await button('离线回放').click();
  const dialog = page.getByRole('dialog'), input = dialog.getByRole('textbox');
  for (const text of [canary, seal({ ...sample(), extra: canary }), '中'.repeat(44000)]) {
    await input.fill(text);
    await button('核对终态').click();
    await dialog.getByText(/无法回放/).waitFor();
    assert.equal(await input.inputValue(), '');
    assert.doesNotMatch(await dialog.innerText(), /金丝雀/);
    assert.equal(await dialog.locator('img,iframe,script,object,a').count(), 0);
  }
  await input.fill(seal({ ...sample(), saved: 'done' }));
  await button('核对终态').press('Enter');
  await dialog.getByText(/终态不一致/).waitFor();
  assert.match(await dialog.innerText(), /已完成.*出错/);
  assert.deepEqual(calls, []);
  assert.deepEqual(await page.evaluate(() => window.io), { builds: 0, clipboard: 0 });
  assert.deepEqual(errors, []);
});
