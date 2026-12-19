/** Exercise the opt-in trial over inert protocol fixtures only. No Electron process or user profile is opened. */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { diagnose } from '../../scripts/desktop-trial.mjs';

const ids = ['a'.repeat(64), 'b'.repeat(64)];

test('strict opt-in accepts only --views and an optional 1–120 second hold before isolated preflight', async () => {
  let probes = 0;
  const fixture = { instances() { probes++; throw Error('inert preflight'); } };
  for (const args of [['--hold=5'], ['--views', '--hold=0'], ['--views', '--hold=121'], ['--views', '--hold=01'],
    ['--views', '--hold=1.5'], ['--views', '--hold=1\n'], ['--views', '--url=http://localhost'], ['--views', '--views']]) {
    await assert.rejects(diagnose([...ids, ...args], fixture), /USAGE/);
  }
  assert.equal(probes, 0);
  for (const args of [[], ['--views'], ['--views', '--hold=1'], ['--views', '--hold=120']]) {
    await assert.rejects(diagnose([...ids, ...args], fixture), /inert preflight/);
  }
  assert.equal(probes, 4);
});

/** Provide a deterministic, empty window with actionable geometry, never a renderer override. */
function layout(width = 1280, open = false, dpr = 1) {
  const box = (x, y, width, height) => ({ x, y, width, height, hit: true });
  const narrow = width <= 960, left = narrow ? 0 : 230, composerX = Math.min(250, width - 520);
  const chatWidth = width - left - (open && width >= 760 ? 300 : 0);
  const buttons = ['btn-composer-tools', 'chip-permission', 'chip-model', 'btn-prompt-draft', 'btn-prompt-optimize', 'ctx-ring', 'btn-send']
    .map((id, index) => ({ ...box(265 + index * 42, 694, 32, 32), id, han: false, iconOnly: true, labelled: true }));
  return { width, height: 760, dpr, scrollWidth: width, panelOpen: open, panel: open ? box(width - 300, 60, 300, 440) : null,
    toggle: box(width - 42, 8, 32, 32), settingsButton: box(172, 690, 26, 26), composer: box(composerX, 600, 520, 140),
    editor: box(composerX + 10, 610, 490, 70), bar: box(composerX + 10, 689, 490, 44), buttons, floating: [], narrow,
    chatScroll: { rect: box(left, 60, chatWidth, 440), clientWidth: chatWidth, scrollWidth: chatWidth, overflowClasses: [] },
    sidebarCollapsed: narrow, badge: narrow ? box(52, 10, 72, 26) : box(90, 690, 72, 26),
    footer: narrow ? null : box(0, 670, 230, 76),
    safe: true, draft: 'empty', focused: false, settings: null, toasts: null, header: box(left, 0, width - left, 46) };
}

test('view diagnostics distinguish a hidden narrow sidebar from bad hits, overflow, overlapping controls and visible text', async () => {
  const { viewIssues } = await import('../../scripts/desktop-views.mjs');
  assert.deepEqual(viewIssues(layout()), []);
  assert.deepEqual(viewIssues(layout(880, true, 1.25)), []);
  const sample = layout();
  sample.scrollWidth++;
  assert.deepEqual(viewIssues(sample), []);
  sample.scrollWidth++;
  sample.buttons[1].hit = false;
  sample.buttons[2].han = true;
  sample.buttons[3].y -= 9;
  sample.buttons[4].iconOnly = false;
  sample.buttons[5].x = sample.buttons[6].x;
  sample.floating.push({ ...sample.editor });
  sample.badge.x = 330;
  const issues = viewIssues(sample);
  for (const issue of ['horizontal-overflow', 'button-hit', 'han-label', 'wrapped', 'not-icon-only', 'overlap', 'floating-editor', 'fingerprint']) {
    assert.ok(issues.includes(issue), issue);
  }
});

test('fingerprint requires a hit inside its visible parent and a narrow header must clear the toggle', async () => {
  const { viewIssues } = await import('../../scripts/desktop-views.mjs');
  const wide = layout(), compact = layout(866, true);
  assert.ok(viewIssues({ ...compact, badge: null }).includes('fingerprint'));
  const expanded = { ...compact, sidebarCollapsed: false, badge: wide.badge, footer: wide.footer };
  for (const view of [wide, compact, expanded]) {
    assert.deepEqual(viewIssues(view), []);
    for (const badge of [null, { ...view.badge, hit: false }, { ...view.badge, x: -5 }, { ...view.badge, y: 360 }]) {
      assert.ok(viewIssues({ ...view, badge }).includes('fingerprint'));
    }
  }
  for (const view of [
    { ...compact, header: null }, { ...compact, header: { ...compact.header, x: -5 } },
    { ...compact, badge: { ...compact.badge, x: compact.toggle.x - compact.badge.width + 1 } },
    { ...compact, sidebarCollapsed: false }, { ...compact, footer: wide.footer },
    { ...expanded, footer: null }, { ...expanded, badge: compact.badge },
    { ...wide, footer: null }, { ...wide, footer: { ...wide.footer, y: 690 } },
    { ...wide, sidebarCollapsed: true, footer: null, header: { ...wide.header, x: 0, width: wide.width }, badge: compact.badge },
  ]) assert.ok(viewIssues(view).includes('fingerprint'), JSON.stringify(view.badge));
});

test('fingerprint parent rounds only its far edges at fractional DPR while the badge stays strictly inside', async () => {
  const { viewIssues } = await import('../../scripts/desktop-views.mjs');
  const footer = { x: 0, y: 736.6666870117188, width: 231.33334350585938, height: 46.66666793823242, hit: true };
  const badge = { x: 69, y: 746.2708740234375, width: 65.58333587646484, height: 26.125, hit: true };
  const wide = { ...layout(1266, true, 1.5), height: 783, footer, badge };
  const compact = layout(866, true, 1.5);
  assert.deepEqual(viewIssues(wide), []);
  assert.deepEqual(viewIssues({ ...compact, header: { ...compact.header, width: compact.width + 0.499 } }), []);
  for (const extra of [0.5, 0.501, 1]) {
    assert.ok(viewIssues({ ...wide, footer: { ...footer, height: wide.height - footer.y + extra } }).includes('fingerprint'));
    assert.ok(viewIssues({ ...compact, header: { ...compact.header, width: compact.width + extra } }).includes('fingerprint'));
  }
  for (const view of [
    { ...wide, footer: { ...footer, x: -0.01 } },
    { ...compact, header: { ...compact.header, y: -0.01 } },
    { ...wide, badge: { ...badge, y: wide.height - badge.height + 0.125 } },
    { ...wide, badge: { ...badge, y: footer.y - 0.01 } },
    { ...wide, badge: { ...badge, hit: false } },
  ]) assert.ok(viewIssues(view).includes('fingerprint'));
});

test('the chat scrollport must not sit behind the panel from 760 through 960 CSS pixels', async () => {
  const { viewIssues, measureViews } = await import('../../scripts/desktop-views.mjs');
  for (const width of [760, 866, 960]) {
    const open = layout(width, true);
    for (const rect of [{ ...open.chatScroll.rect, width }, { ...open.chatScroll.rect, width: open.panel.x + 1 }, null]) {
      assert.ok(viewIssues({ ...open, chatScroll: { ...open.chatScroll, rect } }).includes('chat-panel-overlap'));
    }
    assert.deepEqual(viewIssues(open), []);
    assert.deepEqual(viewIssues(layout(width, false)), []);
  }
  assert.deepEqual(viewIssues(layout(759, true)), []);
  const report = await measureViews(protocol('covered-chat').options);
  assert.equal(report.ok, false);
  assert.equal(report.frames.filter(f => f.issues.includes('chat-panel-overlap')).length, 5);
});

test('the read-only sampler discards unknown text and rejects foreign, disconnected, occupied and unverified renderers', async () => {
  const { sampleWindow, viewIssues } = await import('../../scripts/desktop-views.mjs');
  const { runInNewContext } = await import('node:vm');
  const view = layout(), origin = 'http://127.0.0.1:12345';
  const state = { connected: true, currentId: null, convs: new Map(), turns: [], projects: [], recentProjects: [] };
  const element = rect => ({ checkVisibility: () => true, getBoundingClientRect: () => rect, contains: () => true,
    querySelector: () => ({}), getAttribute: () => 'false', innerText: '', dataset: {} });
  const nodes = new Map(Object.entries({ '#build-fingerprint': element(view.badge), '#input': element(view.editor),
    '#composer': element(view.composer), '.composer-bar': element(view.bar), '#btn-toggle-right': element(view.toggle),
    '.sidebar-foot': element(view.footer), '.topbar': element(view.header) }));
  const badge = nodes.get('#build-fingerprint');
  badge.dataset.verified = 'true';
  badge.textContent = 'aaaaaaaa';
  nodes.get('#input').value = '';
  const button = { ...element(view.buttons[0]), id: 'chip-model', innerText: '不应回传的名称' };
  const context = { window: { H: { state } }, location: { origin, pathname: '/', hash: '', search: '' },
    innerWidth: view.width, innerHeight: view.height, devicePixelRatio: 1, document: { readyState: 'complete',
      documentElement: { scrollWidth: view.width }, querySelector: selector => nodes.get(selector) ?? null,
      querySelectorAll: selector => selector.includes('composer-bar') ? [button] : [], elementFromPoint: () => button } };
  const inspect = () => runInNewContext('(' + sampleWindow.toString() + ')("http://127.0.0.1:12345","aaaaaaaa")', context, { timeout: 200 });
  const scroller = { ...element({ x: 50, y: 0, width: 400, height: 400 }), clientWidth: 400, scrollWidth: 460,
    clientLeft: 0, scrollLeft: 0, querySelectorAll: () => [
      { ...element({ x: 60, width: 450 }), classList: ['suggest-item', 'private-action'] },
      { ...element({ x: 60, width: 100 }), classList: ['empty'] },
    ] };
  nodes.set('#chat-scroll', scroller);
  const sample = inspect();
  assert.deepEqual({ ...sample.chatScroll.rect }, { x: 50, y: 0, width: 400, height: 400, hit: true });
  assert.equal(sample.chatScroll.clientWidth, 400);
  assert.equal(sample.chatScroll.scrollWidth, 460);
  assert.deepEqual(Array.from(sample.chatScroll.overflowClasses), ['suggest-item']);
  assert.doesNotMatch(JSON.stringify(sample), /private-action/);
  assert.ok(viewIssues({ ...layout(), chatScroll: sample.chatScroll }).includes('chat-horizontal-overflow'));
  assert.equal(sample.safe, true);
  assert.equal(sample.buttons[0].han, true);
  assert.doesNotMatch(JSON.stringify(sample), /不应回传|127\.0\.0/);
  nodes.get('#input').value = 'private-value';
  assert.equal(inspect().draft, 'other');
  assert.doesNotMatch(JSON.stringify(inspect()), /private-value/);
  const tab = { ...element(view.toggle), textContent: '钩子' };
  const content = { innerText: '内置保护 最近结果仅取当前会话可核实的记录 用户钩子 完工声明检查 完成前验证 工具循环与熔断 子代理停机补证 操作权限 学习反问',
    querySelector: selector => selector === '.set-head h2' ? tab : null,
    querySelectorAll: selector => selector === '.operator-protections > li' ? Array(6) : [] };
  const dialog = { ...element(view.composer), querySelector: selector => selector === '.set-content' ? content :
    selector === '.set-nav-item.active' ? tab : null, querySelectorAll: () => [tab] };
  nodes.set('dialog.settings[open]', dialog);
  assert.equal(inspect().settings.checks.protections, true);
  content.querySelectorAll = () => Array(5);
  assert.equal(inspect().settings.checks.protections, false);
  nodes.delete('dialog.settings[open]');
  const small = layout(866, true);
  context.innerWidth = small.width;
  nodes.set('#app', { classList: { contains: name => name === 'left-closed' } });
  nodes.set('#sidebar', { checkVisibility: () => false });
  nodes.set('.sidebar-foot', { checkVisibility: () => false });
  nodes.set('.topbar', element(small.header));
  badge.getBoundingClientRect = () => small.badge;
  assert.equal(inspect().sidebarCollapsed, true);
  assert.ok(!viewIssues(inspect()).includes('fingerprint'));
  badge.disabled = true;
  assert.ok(viewIssues(inspect()).includes('fingerprint'));
  badge.disabled = false;
  nodes.delete('.sidebar-foot');
  assert.ok(viewIssues(inspect()).includes('fingerprint'));
  nodes.delete('#build-fingerprint');
  assert.equal(inspect().safe, false);
  nodes.set('#build-fingerprint', badge);
  for (const [object, key, value] of [[state, 'connected', false], [state, 'currentId', 'private'], [state, 'turns', [{}]],
    [context.location, 'origin', 'http://other'], [context.location, 'hash', '#private'], [badge.dataset, 'verified', 'false'],
    [badge, 'textContent', 'bbbbbbbb']]) {
    const previous = object[key];
    object[key] = value;
    assert.equal(inspect().safe, false);
    object[key] = previous;
  }
});

/** A CDP transcript double tracks physical window changes separately from emulated DPI. */
function protocol(fault = '') {
  const nativeDpr = fault === 'high-dpi' ? 1.5 : 1;
  let width = 1280, dpr = nativeDpr, open = false, focused = false, draft = 'empty', tab = -1, captured = 0;
  const calls = [], saved = [];
  const tabs = [0, 1, 2, 3, 4].map(i => ({ x: 100, y: 100 + i * 40, width: 70, height: 30, hit: true }));
  const options = {
    origin: 'http://127.0.0.1:12345', shortId: 'aaaaaaaa', pid: 42,
    pause: async () => {}, check() { if (fault === 'network' && captured) throw Error('blocked request'); },
    save(name, data) { assert.equal(data, 'png'); saved.push(name); return { file: name, bytes: 100, sha256: ids[0] }; },
    async browser(method, params) {
      calls.push([method, params]);
      if (method === 'Browser.getWindowForTarget') { assert.equal(params.targetId, 'owned'); return { windowId: 4, bounds: { windowState: 'normal' } }; }
      assert.equal(params.windowId, 4);
      if (method === 'Browser.setWindowBounds') { width = params.bounds.width; return {}; }
      assert.equal(method, 'Browser.getWindowBounds');
      return { bounds: { width, height: 820, windowState: 'normal' } };
    },
    async send(method, params) {
      calls.push([method, params]);
      if (method === 'Target.getTargetInfo') return { targetInfo: { type: 'page', targetId: 'owned', url: options.origin + '/' } };
      if (method === 'Runtime.evaluate') {
        assert.doesNotMatch(params.expression, /\.click\(|\.style\.|dispatchEvent|\.focus\(|clipboard|location\s*=/i);
        const value = { ...layout(width, open, dpr), draft, focused };
        if (tab >= 0) value.settings = { page: tab, tabs, hooksNeedsPost: fault === 'project', ready: true, checks: { copy: fault !== 'copy', cards: true }, overflow: false, rect: { x: 60, y: 60, width: 700, height: 550 },
          close: { x: 760, y: 80, width: 30, height: 30, hit: true } };
        if (fault === 'covered-chat' && open && value.narrow) value.chatScroll.rect.width = width;
        if (fault === 'occupied') value.safe = false;
        if (fault === 'changed' && captured) value.width++;
        if (fault === 'no-hit') value.toggle.hit = false;
        if (fault === 'han') value.buttons[1].han = true;
        return { result: { value } };
      }
      if (method === 'Page.captureScreenshot') { captured++; return { data: 'png' }; }
      if (method === 'Emulation.setDeviceMetricsOverride') { assert.equal(params.width, width); dpr = params.deviceScaleFactor; return {}; }
      if (method === 'Emulation.clearDeviceMetricsOverride') { dpr = nativeDpr; return {}; }
      if (method === 'Input.dispatchMouseEvent') {
        if (params.type !== 'mouseReleased') return {};
        if (params.x === width - 26) open = !open;
        else if (params.x === 185) tab = 0;
        else if (params.x === 135) tab = tabs.findIndex(b => b.y + 15 === params.y);
        else if (params.x === 775) tab = -1;
        else if (params.x === 505) focused = true;
        else assert.fail('unexpected click');
        return {};
      }
      assert.ok(focused);
      if (method === 'Input.imeSetComposition') draft = 'composing';
      else if (method === 'Input.insertText') { assert.equal(params.text, '中文'); draft = fault === 'lost' ? 'other' : 'committed'; }
      else {
        assert.equal(method, 'Input.dispatchKeyEvent');
        assert.ok(['a', 'Backspace'].includes(params.key));
        if (params.key === 'Backspace') draft = 'empty';
      }
      return {};
    },
  };
  return { options, calls, saved };
}

/** Simulate the startup notice lifecycle over the existing inert CDP transport. */
function noticeTrial(mode) {
  const { options, calls, saved } = protocol();
  const send = options.send, events = [];
  let elapsed = 0, captures = 0, waitingAt, firstAction, clean = 0;
  options.progress = event => {
    events.push(event);
    if (event.stage === 'startup-toast' && waitingAt === undefined) waitingAt = elapsed;
  };
  options.pause = async ms => { elapsed += ms; };
  options.send = async (method, params) => {
    if (method.startsWith('Input.') && !firstAction) firstAction = { elapsed, clean };
    if (method === 'Page.captureScreenshot') captures++;
    const result = await send(method, params);
    if (method === 'Runtime.evaluate') {
      const view = result.result.value;
      const active = mode === 'race' ? captures > 0 : mode === 'persistent' || elapsed < 6000;
      if (active) {
        view.toasts = { x: 700, y: 56, width: 410, height: 40, hit: true };
        if (elapsed === 720) {
          if (mode === 'header') view.toasts.y = 45;
          if (mode === 'editor') view.toasts.y = 561;
          if (mode === 'outside') view.toasts.x = 871;
          if (mode === 'identity') view.safe = false;
        }
      }
      if (!firstAction) clean = active ? 0 : clean + 1;
    }
    return result;
  };
  return { options, calls, saved, events, timing: () => ({ firstAction, waited: elapsed - waitingAt, captures }) };
}

test('startup toast expires naturally before stable panel input and all twenty clean frames', async () => {
  const { measureViews } = await import('../../scripts/desktop-views.mjs');
  const trial = noticeTrial('transient');
  const report = await measureViews(trial.options);
  assert.ok(trial.timing().firstAction.elapsed >= 6000);
  assert.ok(trial.timing().firstAction.clean >= 4);
  assert.equal(report.ok, true);
  assert.equal(report.frames.length, 20);
  assert.ok(report.frames.every(frame => frame.layout.toasts === null));
  assert.equal(report.startupToast.before, true);
  assert.equal(report.startupToast.after, false);
  assert.ok(report.startupToast.samples > 4 && report.startupToast.elapsedMs >= 0);
  assert.ok(trial.events.some(e => e.stage === 'startup-toast' && e.startupToast.after === true));
  assert.ok(trial.events.some(e => e.stage === 'startup-toast' && e.startupToast.after === false));
  const clean = await measureViews(protocol().options);
  assert.equal(clean.startupToast.before, false);
  assert.equal(clean.startupToast.after, false);
});

test('startup toast timeout stops before any input or capture within the eight-second budget', async () => {
  const { measureViews } = await import('../../scripts/desktop-views.mjs');
  const trial = noticeTrial('persistent');
  await assert.rejects(measureViews(trial.options), /toast timeout/);
  const { firstAction, waited, captures } = trial.timing();
  assert.ok(waited >= 7800 && waited <= 8000);
  assert.equal(firstAction, undefined);
  assert.equal(captures, 0);
  assert.equal(trial.events.at(-1).failure, 'timeout');
  assert.equal(trial.events.at(-1).startupToast.after, true);
});

test('startup toast rejects a single obstructed or unauthenticated sample during the wait', async () => {
  const { measureViews } = await import('../../scripts/desktop-views.mjs');
  for (const mode of ['header', 'editor', 'outside', 'identity']) {
    const trial = noticeTrial(mode);
    await assert.rejects(measureViews(trial.options), mode === 'identity' ? /unsafe desktop view/ : /toast overlap/, mode);
    assert.equal(trial.timing().firstAction, undefined);
    assert.equal(trial.timing().captures, 0);
    assert.ok(trial.timing().waited < 600);
  }
});

test('a toast appearing during a screenshot rejects the first attempt without saving or retrying', async () => {
  const { measureViews } = await import('../../scripts/desktop-views.mjs');
  const trial = noticeTrial('race');
  await assert.rejects(measureViews(trial.options), /desktop view changed during screenshot/);
  assert.equal(trial.timing().captures, 1);
  assert.deepEqual(trial.saved, []);
});

test('private session measures real widths, both panels, separate simulated scales, settings and Chromium composition', async () => {
  const { measureViews } = await import('../../scripts/desktop-views.mjs');
  const { options, calls, saved } = protocol();
  const report = await measureViews(options);
  assert.equal(report.ok, true);
  assert.equal(report.frames.length, 20);
  assert.equal(new Set(saved).size, 24);
  assert.ok(saved.every(file => /^view-[a-z0-9-]+\.png$/.test(file)));
  for (const width of [1280, 880]) for (const expanded of [true, false]) {
    const frames = report.frames.filter(f => f.windowWidth === width && f.layout.panelOpen === expanded);
    assert.deepEqual(frames.map(f => f.simulatedDpi), [null, 1, 1.25, 1.5, 2]);
  }
  assert.deepEqual(report.settings.map(s => s.page), ['agents', 'supervisor', 'hooks', 'bot']);
  assert.deepEqual(report.ime, { type: 'chromium-composition', committed: true, cleared: true, sent: false });
  assert.ok(calls.some(([m]) => m === 'Input.imeSetComposition'));
  assert.ok(calls.some(([m]) => m === 'Input.insertText'));
  assert.equal(calls.filter(([m]) => m === 'Emulation.clearDeviceMetricsOverride').length, 4);
  assert.equal((await measureViews(protocol('han').options)).ok, false);
  assert.equal((await measureViews(protocol('copy').options)).ok, false);
  const project = protocol('project');
  const incomplete = await measureViews(project.options);
  assert.deepEqual(incomplete.settings.find(s => s.page === 'hooks'), { page: 'hooks', ok: false, skipped: 'requires hooks/inspect POST' });
  assert.equal(incomplete.ok, false);
  assert.equal(project.saved.filter(name => name.includes('settings-')).length, 3);
  assert.ok(!project.calls.some(([m, p]) => m === 'Input.dispatchMouseEvent' && p.x === 135 && p.y === 235));
});

test('measurement fails closed on target loss, changed pixels, non-hit controls, network refusal and failed IME', async () => {
  const { measureViews } = await import('../../scripts/desktop-views.mjs');
  for (const fault of ['occupied', 'changed', 'no-hit', 'network', 'lost']) {
    const { options, saved } = protocol(fault);
    await assert.rejects(measureViews(options), /unsafe|changed|hit|blocked|draft|composition/, fault);
    if (fault !== 'lost') assert.equal(saved.length, 0);
  }
});

/** Exercise the original nonce, acknowledgment, subscription and shutdown with no process launch. */
function handshake(fault = '') {
  const { options } = protocol();
  const components = { shell: ids[0], backend: ids[1], renderer: ids[0] };
  const flags = ['promptCacheLayers', 'conversationStatus', 'expertCards', 'turnReview', 'deliverySummary',
    'queueBar', 'taskMonitor', 'clarifyButtons', 'planGate'];
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const origin = options.origin, input = new PassThrough(), output = new PassThrough();
  const app = Object.assign(new EventEmitter(), { pid: 3241, exitCode: null, signalCode: null, stdio: [null, null, null, input, output] });
  const state = { checks: 0, captures: 0, views: 0, live: false, refused: false };
  const emit = frame => output.write(JSON.stringify(frame) + '\0');
  const paused = (method, endpoint, type) => emit({ method: 'Fetch.requestPaused', sessionId: 'private', params: {
    requestId: endpoint, resourceType: type, request: { url: origin + endpoint, method, postData: '{"since":0}',
      headers: { Accept: 'text/event-stream', 'Content-Type': 'application/json' } } } });
  const fixture = {
    instances: () => state.live ? [{ pid: app.pid, path: state.exe }] : [],
    verify(candidate) { state.checks++; return { ...candidate, components }; },
    launch(exe, args, { env }) {
      state.live = true;
      state.exe = exe;
      assert.ok(args.includes('--remote-debugging-pipe'));
      assert.ok(!args.some(arg => arg.includes('debugging-port')));
      const loading = pathToFileURL(path.join(path.dirname(exe), 'resources/app.asar/pages/loading.html')).href;
      const receipt = env.TRUTINA_BOOT_RECEIPT;
      fs.writeFileSync(receipt, JSON.stringify({ buildId: ids[0], nonce: env.TRUTINA_BOOT_NONCE, ...components }), { flag: 'wx' });
      const logs = path.join(env.HARNESS_DATA_ROOT, 'logs');
      fs.mkdirSync(logs, { recursive: true });
      fs.writeFileSync(path.join(logs, 'desktop.log'), '[3241] backend ready at ' + origin + ' (pid 3242)');
      input.on('data', async data => {
        const { id, method, params, sessionId } = JSON.parse(data.toString().slice(0, -1));
        let result = {};
        if (method === 'Target.getTargets') result = { targetInfos: [{ type: 'page', url: loading, targetId: 'owned' }] };
        else if (method === 'Target.attachToTarget') result = { sessionId: 'private' };
        else if (method === 'Fetch.enable') setImmediate(() => {
          assert.ok(fs.existsSync(receipt + '.ready'));
          paused('GET', '/', 'Document');
          paused('POST', '/api/chat/events', 'Fetch');
        });
        else if (method === 'Fetch.failRequest') state.refused = true;
        else if (method === 'Browser.close') {
          state.live = false;
          app.exitCode = 0;
          app.emit('exit', 0);
        } else if (method === 'Page.captureScreenshot') {
          state.captures++;
          assert.equal(sessionId, 'private');
          result = { data: png };
        } else if (method === 'Runtime.evaluate' && params.expression.includes('function snapshot(')) {
          const boxes = layout();
          boxes.sidebar = { x: 0, y: 0, width: 230, height: 760 };
          boxes.chat = { x: 230, y: 50, width: 1050, height: 710 };
          if (fault === 'initial') boxes.scrollWidth += 100;
          result = { result: { value: { origin, blank: true, verified: true, shortId: 'aaaaaaaa', layout: boxes,
            features: Object.fromEntries(flags.map(key => [key, true])) } } };
        } else if (method.startsWith('Browser.')) result = await options.browser(method, params);
        else if (['Runtime.evaluate', 'Target.getTargetInfo'].includes(method) || /^(Input|Emulation)\./.test(method)) {
          assert.equal(sessionId, 'private');
          assert.equal(state.checks, 2);
          assert.ok(state.captures > 0);
          state.views++;
          if (fault === 'post' && state.views === 1) paused('POST', '/api/chat/knowledge/originals', 'Fetch');
          if (fault === 'console' && state.views === 1) emit({ method: 'Runtime.consoleAPICalled', sessionId, params: { type: 'error' } });
          result = params.expression?.endsWith('.safe') ? { result: { value: true } } : await options.send(method, params);
        }
        emit({ id, result });
      });
      return app;
    },
  };
  return { fixture, state };
}

test('views begin after the verified first screenshot, share the pipe and record original PNG bytes in the private root', async () => {
  const { fixture, state } = handshake();
  const report = await diagnose([...ids, '--views', '--hold=1'], fixture);
  assert.equal(report.ok, true);
  assert.deepEqual(report.views.manual, { pid: 3241, seconds: 1 });
  assert.equal(report.views?.frames.length, 20);
  assert.equal(report.views.settings.length, 4);
  assert.equal(state.captures, 25);
  assert.equal(report.shutdown, 'closed');
  for (const { screenshot } of [...report.views.frames, ...report.views.settings]) {
    const bytes = fs.readFileSync(path.join(report.root, screenshot.file));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), screenshot.sha256);
    assert.equal(bytes.length, screenshot.bytes);
  }
});

test('views never bypass a bad first layout, the POST rule or a console exception', async () => {
  const rejected = handshake('initial');
  const report = await diagnose([...ids, '--views'], rejected.fixture);
  assert.equal(report.ok, false);
  assert.equal(rejected.state.views, 0);
  for (const fault of ['post', 'console']) {
    const { fixture, state } = handshake(fault);
    await assert.rejects(diagnose([...ids, '--views'], fixture), /blocked|console/);
    assert.equal(state.live, false);
    if (fault === 'post') assert.equal(state.refused, true);
  }
});

test('only explicit rejection of a window command permits the verified PID fallback, never a pipe or identity failure', async () => {
  const { measureViews } = await import('../../scripts/desktop-views.mjs');
  for (const rejected of ['Browser.getWindowForTarget', 'Browser.getWindowBounds', 'Browser.setWindowBounds']) {
    const { options } = protocol();
    const original = options.browser, widths = [];
    options.browser = async (method, params) => {
      if (method === rejected) throw Error('DevTools rejected ' + method);
      return original(method, params);
    };
    options.nativeResize = async width => {
      widths.push(width);
      await original('Browser.setWindowBounds', { windowId: 4, bounds: { width } });
      return { width };
    };
    const report = await measureViews(options);
    assert.equal(report.ok, true);
    assert.deepEqual(widths, [1280, 880, 1280]);
    assert.ok(report.frames.every(f => f.resize === 'owned-win32'));
  }
  const { options } = protocol();
  options.browser = async () => { throw Error('private DevTools pipe closed'); };
  options.nativeResize = () => assert.fail('must not fall back after disconnect');
  await assert.rejects(measureViews(options), /pipe closed/);
});

test('bounded manual hold reports the trial PID only and stops when the connection or network guard fails', async () => {
  const { holdViews } = await import('../../scripts/desktop-views.mjs');
  const notices = [];
  let now = 0, samples = 0;
  const options = { seconds: 1, pid: 4851, notify: item => notices.push(item), check() {},
    inspect: async () => { samples++; return true; }, clock: () => now, pause: async ms => { now += ms; } };
  await holdViews(options);
  assert.deepEqual(notices, [{ phase: 'manual-input', pid: 4851, seconds: 1 }]);
  assert.equal(now, 1000);
  assert.ok(samples >= 5);
  await assert.rejects(holdViews({ ...options, seconds: 121 }), /hold/);
  await assert.rejects(holdViews({ ...options, inspect: async () => false }), /disconnected/);
  await assert.rejects(holdViews({ ...options, check() { throw Error('blocked'); } }), /blocked/);
});

test('native resize isolates CLIXML progress and both output streams', () => {
  const src = fs.readFileSync(new URL('../../scripts/desktop-trial.mjs', import.meta.url), 'utf8');
  const helper = src.slice(src.indexOf('function resizeOwnedWindow('), src.indexOf('/** No fallback build'));
  assert.match(helper, /\$ProgressPreference\s*=\s*'SilentlyContinue'/);
  assert.match(helper, /stdio:\s*\['ignore', 'pipe', 'pipe'\]/);
  assert.doesNotMatch(helper, /console\.|\.stderr/);
});

test('150 percent DPR reports native and emulated frames separately, progress exposes only bounded diagnostics', async () => {
  const { measureViews } = await import('../../scripts/desktop-views.mjs');
  const events = [], progress = data => events.push(data);
  const report = await measureViews({ ...protocol('high-dpi').options, progress });
  assert.equal(report.frames[0].dpiSource, 'native');
  assert.equal(report.frames[0].nativeDpr, 1.5);
  assert.equal(report.frames[3].dpiSource, 'emulated');
  assert.equal(report.frames[3].matchesNativeDpr, true);
  assert.ok(events.some(e => e.stage === 'settings-hooks' && e.width === 1280));
  assert.ok(events.some(e => e.stage === 'saved' && e.open && e.scale === 1.25 && e.lastWidth === 1280 && e.dpr === 1.25));
  const failure = protocol('high-dpi').options;
  const send = failure.send;
  failure.send = (method, params) => {
    if (method === 'Emulation.setDeviceMetricsOverride') throw Error('DevTools rejected private-value');
    return send(method, params);
  };
  await assert.rejects(measureViews({ ...failure, progress }), /rejected/);
  const last = events.at(-1);
  assert.equal(last.failure, 'cdp-rejected');
  assert.equal(last.stage, 'metrics');
  assert.equal(last.scale, 1);
  assert.equal(last.dpr, 1.5);
  assert.ok(last.elapsedMs >= 0);
  assert.doesNotMatch(JSON.stringify(events), /private-value|127\.0\.0|aaaaaaaa|中文/);
});

/** Replay the renderer's raw DPR independently of the requested override and native size. */
function measuredDpr(first, second = 1.5, restored = 1.5) {
  const { options } = protocol('high-dpi');
  const send = options.send;
  let observed = 1.5;
  options.send = async (method, params) => {
    const response = await send(method, params);
    if (method === 'Emulation.setDeviceMetricsOverride') observed = params.deviceScaleFactor === 1.25 ? first : params.deviceScaleFactor === 1.5 ? second : params.deviceScaleFactor;
    if (method === 'Emulation.clearDeviceMetricsOverride') observed = restored;
    if (method === 'Runtime.evaluate') response.result.value.dpr = observed;
    return response;
  };
  return options;
}

test('DPR tolerates Chromium rounding on settle, native comparison and restore without rounding the receipt', async () => {
  const { measureViews } = await import('../../scripts/desktop-views.mjs');
  const raw = 1.2499999701976776;
  const report = await measureViews(measuredDpr(raw, 1.49999997, 1.50000003));
  assert.equal(report.frames[2].layout.dpr, raw);
  assert.equal(report.frames[2].simulatedDpi, 1.25);
  assert.equal(report.frames[2].matchesNativeDpr, false);
  assert.equal(report.frames[3].matchesNativeDpr, true);
  assert.equal(report.frames[3].dpiSource, 'emulated');
  assert.equal(report.frames[5].nativeDpr, 1.50000003);
});

test('DPR rejects drift beyond 1e-6, non-numbers and an incorrect native restore', async () => {
  const { measureViews } = await import('../../scripts/desktop-views.mjs');
  for (const value of [1.2500011, 1.24, NaN, Infinity, '1.25']) {
    await assert.rejects(measureViews(measuredDpr(value)), /did not settle/);
  }
  await assert.rejects(measureViews(measuredDpr(1.25, 1.5, 1.499)), /did not settle/);
});
