// Exercise the offline diagnostic with an inert process and in-memory DevTools pipes only.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { runInNewContext } from 'node:vm';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { crc32 } from 'node:zlib';

const trial = await import('../../scripts/desktop-trial.mjs').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && error.url?.endsWith('/desktop-trial.mjs')) return {};
  throw error;
});
const buildId = 'a'.repeat(64), trustId = 'b'.repeat(64);
const components = { shell: 'c'.repeat(64), backend: 'd'.repeat(64), renderer: 'e'.repeat(64) };
// A complete 1×1 grayscale + alpha PNG, independent of the host display.
const tinyPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const flags = ['promptCacheLayers', 'conversationStatus', 'expertCards', 'turnReview', 'deliverySummary',
  'queueBar', 'taskMonitor', 'clarifyButtons', 'planGate'];

test('trial CLI rejects overrides and non-canonical IDs before any process or store access', () => {
  for (const args of [[], [buildId], [buildId, trustId, '--exe=x'], [buildId, trustId + '\n'],
    [buildId.toUpperCase(), trustId], ['..\\trutina.exe', trustId], [buildId, '--boot']]) {
    const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/desktop-trial.mjs', ...args],
      { windowsHide: true, timeout: 4000, encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /USAGE/);
  }
});

test('preflight never prepares, selects, activates or launches with uncertain verification or live instances', async () => {
  assert.equal(typeof trial.diagnose, 'function');
  for (const mode of ['live', 'late', 'damaged', 'trust', 'wrongRoot', 'query', 'spawn']) {
    let starts = 0, checks = 0;
    const fixture = {
      instances() {
        if (mode === 'query') throw Error('query');
        checks++;
        return mode === 'live' || (mode === 'late' && checks > 1) ? [{ pid: 123 }] : [];
      },
      verify(candidate) {
        if (mode === 'damaged') throw Error('damaged');
        return { ...candidate, components, ...(mode === 'trust' ? { trustId: buildId } : {}),
          ...(mode === 'wrongRoot' ? { root: 'F:\\other' } : {}) };
      },
      launch() { starts++; throw Error('spawn'); },
    };
    await assert.rejects(trial.diagnose([buildId, trustId], fixture), /running|identity|damaged|query|spawn/);
    assert.equal(starts, mode === 'spawn' ? 1 : 0, mode);
  }
});

/** A private duplex CDP fixture. It cannot create a process, a listening port or a real boot receipt. */
function desktop(mode = 'ok', { resourceType = 'Fetch', disabledFlag, png = tinyPng, toastAt } = {}) {
  const state = { checks: 0, closes: 0, kills: 0, methods: [], refusals: [], live: false };
  const origin = 'http://127.0.0.1:17321';
  const sessionId = 'one';
  const app = new EventEmitter();
  const input = new PassThrough(), output = new PassThrough();
  const stop = (code = 0, signal = null) => {
    state.live = false;
    app.exitCode = code;
    app.signalCode = signal;
    app.emit('exit', code, signal);
  };
  Object.assign(app, { pid: 1122, exitCode: null, signalCode: null, stdio: [null, null, null, input, output],
    kill() { state.kills++; stop(); return true; } });
  const send = value => output.write(JSON.stringify(value) + '\0');
  const event = (method, params) => send({ sessionId, method, params });
  const fixture = {
    verify(candidate) {
      if (++state.checks === 2 && mode === 'changed') throw Error('changed');
      return { ...candidate, components };
    },
    instances() {
      return state.live ? [{ pid: mode === 'foreign' ? 999 : app.pid, path: state.exe, visible: true }] : [];
    },
    launch(exe, args, options) {
      Object.assign(state, { exe, args, options, live: true });
      state.image = path.join(path.dirname(options.env.PORTABLE_EXECUTABLE_DIR), 'trial.png');
      if (mode === 'existingPng') fs.writeFileSync(state.image, 'untouched', { flag: 'wx' });
      const env = options.env;
      const receipt = env.TRUTINA_BOOT_RECEIPT;
      assert.match(receipt, /^E:\\agent\\codex\\tmp\\trutina-trial-[0-9a-f]{32}\\receipts\\[a-f0-9]{32}\.json$/);
      const nonce = env.TRUTINA_BOOT_NONCE;
      assert.deepEqual(fs.readdirSync(env.PORTABLE_EXECUTABLE_DIR), []);
      fs.writeFileSync(receipt, JSON.stringify({ buildId, nonce, ...components,
        ...(mode === 'badNonce' ? { nonce: '0'.repeat(32) } : {}),
        ...(mode === 'badHash' ? { renderer: trustId } : {}) }), { flag: 'wx' });
      state.ready = receipt + '.ready';
      if (mode === 'early') fs.writeFileSync(state.ready, '{}', { flag: 'wx' });
      const shell = pathToFileURL(path.join(path.dirname(exe), 'resources/app.asar/pages/loading.html')).href;
      const logs = path.join(env.HARNESS_DATA_ROOT, 'logs');
      fs.mkdirSync(logs, { recursive: true });
      fs.writeFileSync(path.join(logs, 'desktop.log'), 'now [1122] backend ready at ' + origin + ' (pid 1123) after 123 ms\n');
      input.on('data', data => {
        const { id, method, params, sessionId: target } = JSON.parse(data.toString().slice(0, -1));
        state.methods.push(method);
        let result = {};
        if (method === 'Target.getTargets') result = { targetInfos: [{ type: 'page', targetId: 'primary', url: shell }] };
        if (method === 'Target.attachToTarget') result = { sessionId };
        if (method === 'Fetch.enable') {
          assert.equal(fs.existsSync(state.ready), false);
          if (mode === 'pipe') { send({ id, error: { message: 'blocked' } }); return; }
          if (mode === 'lateReceipt') fs.writeFileSync(receipt, '{}');
          // The actual page sends its requests independently, after receiving the ACK.
          setImmediate(() => {
            if (!state.live || !fs.existsSync(state.ready)) return;
            state.requested = true;
            if (mode === 'noOrigin') {
              event('Fetch.requestPaused', { requestId: 'early', resourceType: 'Fetch',
                request: { url: origin + '/api/chat/bootstrap?key=private', method: 'GET' } });
              return;
            }
            event('Fetch.requestPaused', { requestId: 'doc', resourceType: 'Document',
              request: { url: mode === 'external' ? 'https://invalid.invalid/' : origin + '/', method: 'GET' } });
            const headers = { Accept: 'text/event-stream', 'Content-Type': 'application/json', Origin: origin, Authorization: 'Bearer fake' };
            const request = { url: origin + '/api/chat/events', method: 'POST', headers, postData: '{"since":0}' };
            if (mode === 'twoBlocked') {
              event('Fetch.requestPaused', { requestId: 'private-id', resourceType: 'private-type',
                request: { url: origin + '/api/chat/conversations/private-id?key=private-query#private-fragment',
                  method: 'private-method', headers: { Authorization: 'Bearer private-token' }, postData: 'private-body' } });
              request.postData = 'private-second';
            }
            if (mode === 'duplicateHeader') headers.accept = 'private-duplicate';
            if (mode === 'missingBody') delete request.postData;
            if (mode === 'wrongEndpoint') request.url = origin + '/api/chat/models/refresh';
            if (mode === 'otherGateway') request.url = 'http://127.0.0.1:3425/api/chat/events';
            if (mode === 'credentials') request.url = request.url.replace('://', '://private:secret@');
            if (mode === 'queryString') request.url += '?other=1';
            if (mode === 'wrongSource') headers.Origin = 'http://127.0.0.1:1234';
            if (mode === 'notSSE') headers.Accept = 'application/json';
            if (mode === 'wrongContent') headers['Content-Type'] = 'text/plain';
            if (mode === 'unexpectedBody') request.postData = '{"since":0,"prompt":"x"}';
            if (mode === 'negativeCursor') request.postData = '{"since":-1}';
            if (mode === 'maxCursor') request.postData = '{"since":9007199254740991}';
            if (mode === 'unsafeCursor') request.postData = '{"since":9007199254740992}';
            if (mode === 'duplicateCursor') request.postData = '{"since":0,"since":1}';
            if (mode === 'crossSite') headers['Sec-Fetch-Site'] = 'cross-site';
            if (mode === 'documentDest') headers['Sec-Fetch-Dest'] = 'document';
            if (mode === 'navigationHeader') headers['Sec-Fetch-Mode'] = 'navigate';
            if (mode !== 'external') event('Fetch.requestPaused', { requestId: 'sse',
              resourceType: mode === 'navigation' ? 'Document' : resourceType, request });
            if (mode === 'console') event('Runtime.exceptionThrown', { exceptionDetails: { text: 'token=private', lineNumber: 7 } });
          });
        }
        if (method === 'Runtime.evaluate') {
          (state.samples ??= []).push(performance.now());
          assert.ok(fs.existsSync(state.ready));
          if (!state.subscribed) {
            state.earlyEvaluation = true;
            send({ id, error: { message: 'Execution context was destroyed during navigation' } });
            return;
          }
          const features = Object.fromEntries(flags.map(name => [name, true]));
          if (mode === 'missing') delete features.planGate;
          if (disabledFlag) features[disabledFlag] = false;
          const width = toastAt ? 1266 : mode === 'resize' && state.samples.length === 1 ? 1200 : 1250;
          const height = toastAt ? 784 : 900;
          const node = (x, y, w, h) => ({ getBoundingClientRect: () => ({
            x, y, width: w, height: h, left: x, top: y, right: x + w, bottom: y + h,
          }) });
          const stack = toastAt?.(state.samples.length);
          const nodes = {
            '#build-fingerprint': { ...node(92, height - 40, 82, 26), hidden: false, dataset: { verified: 'true' },
              textContent: mode === 'stale' ? '00000000' : buildId.slice(0, 8) },
            '#sidebar': node(0, 0, 264, height),
            '.topbar': node(268, 0, width - 268, 50),
            '#chat-view': node(268, 50, width - 268, height - 50),
            '#composer': node(377, height - 135, 780, 119),
            '#input': { ...node(393, height - 120, 748, mode === 'invisible' ? 0 : 49), value: '' },
            '#toasts': { ...node(stack?.x ?? width - 12, stack?.y ?? 58, stack?.width ?? 0, stack?.height ?? 0),
              childElementCount: stack?.empty || !stack ? 0 : 1, checkVisibility: () => !stack?.hidden,
              textContent: 'private-toast' },
          };
          const document = { readyState: 'complete', getElementById: id => nodes['#' + id] ?? null,
            documentElement: { scrollWidth: mode === 'overflow' ? 1700 : width }, querySelector: selector => nodes[selector] ?? null };
          const page = { settings: { features }, connected: true, currentId: null, convs: new Map(),
            projects: [], recentProjects: [], turns: [] };
          if (mode === 'nonblank' && state.samples.length > 1) page.currentId = 'private-conversation';
          const value = runInNewContext(params.expression, { document, location: { origin, pathname: '/' }, innerWidth: width,
            innerHeight: height, window: { H: { state: page } } }, { timeout: 200 });
          assert.doesNotMatch(JSON.stringify(value), /private-toast/);
          result = { result: { value } };
        }
        if (method === 'Page.captureScreenshot') {
          state.capture = { target, params, subscribed: state.subscribed, at: performance.now() };
          result = { data: png };
        }
        if (method === 'Fetch.failRequest') state.blocked = params.requestId;
        if (method === 'Fetch.failRequest') state.refusals.push(params);
        if (method === 'Fetch.continueRequest' && params.requestId === 'sse') state.subscribed = true;
        if (method === 'Browser.close') {
          state.closes++;
          if (mode === 'noClose') { send({ id, error: { message: 'no close' } }); return; }
          if (mode === 'pipeEnds' || mode === 'closeRejected') {
            if (mode === 'pipeEnds') output.end();
            else send({ id, error: { message: 'private rejection detail' } });
            setTimeout(() => { if (state.live) stop(); }, 120);
            return;
          }
          if (mode === 'nonzero' || mode === 'signal') {
            send({ id, result });
            if (mode === 'nonzero') stop(7);
            else stop(null, 'SIGTERM');
            return;
          }
          stop();
        }
        send({ id, result });
        if (method === 'Runtime.evaluate' && mode === 'earlyQuit') stop();
      });
      if (mode === 'exit') stop();
      return app;
    },
  };
  return { fixture, state };
}

test('GPU trial uses empty driver directories inside its own root without disabling acceleration', async () => {
  const { fixture, state } = desktop();
  const report = await trial.diagnose([buildId, trustId], fixture);
  const { cwd, env } = state.options;
  assert.equal(state.options.windowsHide, false);
  assert.equal(state.args.includes('--disable-gpu'), false);
  assert.ok(state.args.includes('--disable-gpu-shader-disk-cache'));
  assert.ok(state.args.includes('--disable-background-networking'));
  assert.ok(state.args.includes('--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'));
  assert.equal(env.ALLUSERSPROFILE, env.ProgramData);
  assert.notEqual(cwd, env.ProgramData);
  for (const dir of [cwd, env.ProgramData]) {
    assert.equal(path.dirname(dir), report.root);
    assert.equal(dir.includes(env.TRUTINA_BOOT_NONCE), false);
    assert.deepEqual(fs.readdirSync(dir), []);
  }
  assert.equal(state.image, path.join(report.root, 'trial.png'));
  assert.ok(fs.existsSync(state.image));
  assert.equal(report.ok, true);
});

test('a private pipe observes the verified GUI and nine switches only after an isolated, second verified ACK', async () => {
  const { fixture, state } = desktop();
  const report = await trial.diagnose([buildId, trustId], fixture);
  assert.equal(state.checks, 2);
  assert.equal(state.exe, 'F:\\harness\\trutina-launcher\\generations\\' + buildId + '\\trutina.exe');
  assert.equal(state.options.shell, false);
  assert.deepEqual(state.options.stdio, ['ignore', 'ignore', 'ignore', 'pipe', 'pipe']);
  assert.ok(state.args.includes('--remote-debugging-pipe'));
  assert.ok(state.args.includes('--proxy-server=http://127.0.0.1:1'));
  assert.doesNotMatch(state.args.join(' '), /--inspect|debugging-port|--quit|prefer-local|launch-local|no-sandbox/);
  const env = state.options.env;
  for (const name of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'HARNESS_DATA_ROOT',
    'XDG_CACHE_HOME', 'PI_CODING_AGENT_DIR', 'PORTABLE_EXECUTABLE_DIR']) {
    assert.ok(env[name].startsWith(report.root + '\\'), name);
  }
  for (const key of ['NODE_OPTIONS', 'NODE_PATH', 'MAGPIE_API_KEY', 'TRUTINA_RELAY_POLICY', 'HARNESS_DESKTOP_BACKEND',
    'ELECTRON_RUN_AS_NODE', 'HARNESS_LOCAL_RELEASE_ROOT']) assert.equal(env[key], undefined, key);
  assert.equal(env.HARNESS_MAGPIE_URL, 'http://127.0.0.1:1');
  assert.equal(env.HARNESS_TRUTINA_OFFLINE, '1');
  assert.equal(env.TRUTINA_OFFLINE, undefined, 'reserved launcher namespace stays sealed');
  assert.equal(env.TRUTINA_BUILD_ID, buildId);
  assert.equal(env.PORTABLE_EXECUTABLE_DIR, path.join(report.root, 'profile'));
  assert.deepEqual(JSON.parse(fs.readFileSync(state.ready)), { buildId, nonce: env.TRUTINA_BOOT_NONCE });
  assert.equal(report.shortId, buildId.slice(0, 8));
  assert.deepEqual(Object.keys(report.features).sort(), [...flags].sort());
  assert.equal(report.layout.width, 1250);
  assert.equal(report.ok, true);
  assert.deepEqual(report.errors, []);
  assert.ok(state.methods.includes('Fetch.continueRequest'));
  assert.equal(state.subscribed, true);
  assert.equal(state.earlyEvaluation, undefined);
  assert.equal(state.live, false);
  assert.equal(state.closes, 1);
  assert.equal(state.kills, 0);
});

const raised = { x: 834, y: 58, width: 420, height: 112 };
const lowered = { ...raised, x: 830, y: 656 };

test('toast overlap with either toolbar or viewport overflow fails even if the first notice disappears', async () => {
  for (const [name, toastAt] of [
    ['composer', () => lowered],
    ['header', () => ({ ...raised, y: 48.75 })],
    ['viewport', () => ({ ...raised, x: 847.25 })],
    ['transient', sample => sample === 1 ? lowered : null],
  ]) {
    const { fixture, state } = desktop('ok', { toastAt });
    const report = await trial.diagnose([buildId, trustId], fixture);
    assert.equal(report.ok, false, name);
    assert.equal(report.shutdown, 'closed');
    assert.deepEqual(report.toastViolation.toasts, toastAt(1));
    assert.doesNotMatch(JSON.stringify(report), /private-toast/);
    if (name === 'transient') {
      assert.ok(state.samples.length > 1);
      assert.equal(report.layout.toasts, null);
    }
  }
});

test('toast stack below the header is safe, including one-pixel edges, empty and invisible stacks', async () => {
  for (const [stack, expected] of [
    [raised, raised],
    [{ ...raised, x: 847, y: 49 }, { ...raised, x: 847, y: 49 }],
    [{ ...raised, y: 538 }, { ...raised, y: 538 }],
    [{ ...lowered, empty: true }, null],
    [{ ...lowered, hidden: true }, null],
  ]) {
    const { fixture } = desktop('ok', { toastAt: () => stack });
    const report = await trial.diagnose([buildId, trustId], fixture);
    assert.equal(report.ok, true);
    assert.deepEqual(report.layout.header, { x: 268, y: 0, width: 998, height: 50 });
    assert.deepEqual(report.layout.toasts, expected);
    assert.doesNotMatch(JSON.stringify(report), /private-toast/);
  }
});

test('no ACK after an early exit, foreign PID, bad receipt, package change or failed interception', async () => {
  for (const mode of ['exit', 'foreign', 'badNonce', 'badHash', 'early', 'changed', 'lateReceipt', 'pipe']) {
    const { fixture, state } = desktop(mode);
    await assert.rejects(trial.diagnose([buildId, trustId], fixture), /trial|ready|changed|DevTools/);
    assert.equal(state.live, false, mode);
    assert.equal(state.kills, 0);
    if (mode === 'early') assert.equal(fs.readFileSync(state.ready, 'utf8'), '{}');
    else assert.equal(fs.existsSync(state.ready), false, mode);
  }
});

test('a blocked request, stale badge or missing switch stops the GUI trial', async () => {
  for (const mode of ['external', 'stale', 'missing']) {
    const { fixture, state } = desktop(mode);
    await assert.rejects(trial.diagnose([buildId, trustId], fixture), /blocked|identity|switches/);
    if (mode === 'external') assert.equal(state.blocked, 'doc');
    assert.equal(state.live, false);
  }
});

test('only the same-origin non-navigation SSE subscription may POST the numeric resume cursor', async () => {
  for (const mode of ['wrongEndpoint', 'otherGateway', 'queryString', 'wrongSource', 'notSSE', 'wrongContent',
    'unexpectedBody', 'negativeCursor', 'navigation', 'navigationHeader']) {
    const { fixture, state } = desktop(mode);
    await assert.rejects(trial.diagnose([buildId, trustId], fixture), /blocked/, mode);
    assert.equal(state.blocked, 'sse', mode);
    assert.equal(state.subscribed, undefined);
    assert.equal(state.live, false);
  }
});

test('console exceptions, invisible input, overflowing layout and forced shutdown cannot claim success', async () => {
  for (const mode of ['console', 'invisible', 'overflow', 'noClose']) {
    const { fixture, state } = desktop(mode);
    const report = await trial.diagnose([buildId, trustId], fixture);
    assert.equal(report.ok, false, mode);
    assert.equal(state.live, false);
    assert.equal(state.kills, mode === 'noClose' ? 1 : 0);
    if (mode === 'noClose') {
      assert.equal(report.shutdown, 'forced');
      assert.equal(report.closeAck, 'rejected');
      assert.ok(report.elapsedMs >= 6400);
    }
    if (mode === 'console') {
      assert.deepEqual(report.errors, [{ method: 'Runtime.exceptionThrown', line: 7 }]);
      assert.doesNotMatch(JSON.stringify(report), /private/);
    }
  }
});

test('the first denial survives later blocks and exposes only a digest of an unknown pathname', async () => {
  const { fixture, state } = desktop('twoBlocked');
  const digest = createHash('sha256').update('/api/chat/conversations/private-id').digest('hex').slice(0, 12);
  await assert.rejects(trial.diagnose([buildId, trustId], fixture), error => {
    assert.doesNotMatch(error.message, /private|Bearer|127\.0\.0\.1|conversations|https?:|[?#]/);
    assert.equal(error.message, 'blocked unexpected network request method=unknown type=unknown origin=same ' +
      'path=unknown:sha256:' + digest + ' reason=path');
    return true;
  });
  assert.deepEqual(state.refusals, ['private-id', 'sse'].map(requestId => ({ requestId, errorReason: 'BlockedByClient' })));
  assert.equal(state.subscribed, undefined);
  assert.equal(state.live, false);
});

test('blocked CDP requests report fixed fields and the subscription rejection category without request values', async () => {
  for (const [mode, expected, id = 'sse'] of [
    ['noOrigin', 'GET Fetch unset /api/chat/bootstrap origin', 'early'],
    ['external', 'GET Document cross / origin', 'doc'],
    ['wrongEndpoint', 'POST Fetch same /api/chat/models/refresh path'],
    ['otherGateway', 'POST Fetch cross /api/chat/events origin'],
    ['queryString', 'POST Fetch same /api/chat/events url'],
    ['navigation', 'POST Document same /api/chat/events type'],
    ['duplicateHeader', 'POST Fetch same /api/chat/events header.invalid'],
    ['wrongSource', 'POST Fetch same /api/chat/events header.origin'],
    ['notSSE', 'POST Fetch same /api/chat/events header.accept'],
    ['wrongContent', 'POST Fetch same /api/chat/events header.content-type'],
    ['navigationHeader', 'POST Fetch same /api/chat/events header.sec-fetch-mode'],
    ['missingBody', 'POST Fetch same /api/chat/events postData.missing'],
    ['unexpectedBody', 'POST Fetch same /api/chat/events postData.invalid'],
    ['negativeCursor', 'POST Fetch same /api/chat/events postData.invalid'],
  ]) {
    const { fixture, state } = desktop(mode);
    const [method, type, origin, path, reason] = expected.split(' ');
    await assert.rejects(trial.diagnose([buildId, trustId], fixture), {
      message: `blocked unexpected network request method=${method} type=${type} origin=${origin} path=${path} reason=${reason}`,
    }, mode);
    assert.deepEqual(state.refusals, [{ requestId: id, errorReason: 'BlockedByClient' }], mode);
    assert.equal(state.subscribed, undefined, mode);
    assert.equal(state.live, false, mode);
  }
});

test('XHR may carry the exact same-origin SSE POST with a zero or maximum safe cursor', async () => {
  for (const mode of ['ok', 'maxCursor']) {
    const { fixture, state } = desktop(mode, { resourceType: 'XHR' });
    const report = await trial.diagnose([buildId, trustId], fixture);
    assert.equal(report.ok, true, mode);
    assert.equal(state.subscribed, true);
    assert.deepEqual(state.refusals, []);
    assert.equal(state.live, false);
  }
});

test('XHR still blocks forged targets, unsafe cursors and navigation headers, as do other CDP types', async () => {
  for (const [mode, reason, resourceType = 'XHR'] of [
    ['wrongEndpoint', 'path'], ['otherGateway', 'origin'], ['credentials', 'credentials'], ['queryString', 'url'],
    ['wrongSource', 'header.origin'], ['duplicateHeader', 'header.invalid'], ['notSSE', 'header.accept'],
    ['wrongContent', 'header.content-type'], ['navigationHeader', 'header.sec-fetch-mode'],
    ['documentDest', 'header.sec-fetch-dest'], ['crossSite', 'header.sec-fetch-site'],
    ['missingBody', 'postData.missing'], ['negativeCursor', 'postData.invalid'], ['unsafeCursor', 'postData.invalid'],
    ['duplicateCursor', 'postData.invalid'], ['unexpectedBody', 'postData.invalid'],
    ['ok', 'type', 'EventSource'], ['ok', 'type', 'Other'],
  ]) {
    const { fixture, state } = desktop(mode, { resourceType });
    const origin = mode === 'otherGateway' ? 'cross' : 'same';
    const route = mode === 'wrongEndpoint' ? '/api/chat/models/refresh' : '/api/chat/events';
    await assert.rejects(trial.diagnose([buildId, trustId], fixture), {
      message: `blocked unexpected network request method=POST type=${resourceType} origin=${origin} path=${route} reason=${reason}`,
    }, mode);
    assert.deepEqual(state.refusals, [{ requestId: 'sse', errorReason: 'BlockedByClient' }], mode);
    assert.equal(state.subscribed, undefined, mode);
    assert.equal(state.live, false, mode);
  }
});

test('a fresh isolated trial reports failure if any one of the nine GUI switches is false', async () => {
  for (const disabledFlag of flags) {
    const { fixture, state } = desktop('ok', { disabledFlag });
    const report = await trial.diagnose([buildId, trustId], fixture);
    assert.equal(report.features[disabledFlag], false, disabledFlag);
    assert.equal(report.ok, false, disabledFlag);
    assert.equal(state.subscribed, true);
    assert.equal(state.live, false);
  }
});

test('shutdown waits for a clean process exit even when the pipe ends or rejects Browser.close first', async () => {
  for (const [mode, ack] of [['pipeEnds', 'closed'], ['closeRejected', 'rejected']]) {
    const { fixture, state } = desktop(mode);
    const report = await trial.diagnose([buildId, trustId], fixture);
    assert.equal(report.ok, true, mode);
    assert.equal(report.shutdown, 'closed');
    assert.equal(report.exitCode, 0);
    assert.equal(report.closeAck, ack);
    assert.ok(Number.isInteger(report.elapsedMs) && report.elapsedMs >= 100);
    assert.doesNotMatch(JSON.stringify(report), /private rejection detail/);
    assert.equal(state.closes, 1);
    assert.equal(state.kills, 0);
    assert.equal(state.live, false);
  }
});

test('shutdown rejects early exits and cannot accept an acknowledged close followed by an abnormal exit', async () => {
  const early = desktop('earlyQuit');
  await assert.rejects(trial.diagnose([buildId, trustId], early.fixture), /trial exited|pipe closed/);
  assert.equal(early.state.closes, 0);
  for (const [mode, code] of [['nonzero', 7], ['signal', null]]) {
    const { fixture, state } = desktop(mode);
    const report = await trial.diagnose([buildId, trustId], fixture);
    assert.equal(report.ok, false, mode);
    assert.equal(report.closeAck, 'received');
    assert.equal(report.exitCode, code);
    assert.notEqual(report.shutdown, 'closed');
    assert.equal(state.kills, 0);
    assert.equal(state.live, false);
  }
});

test('screenshot uses the private workbench session after a stable blank layout and records exact PNG bytes', async () => {
  const { fixture, state } = desktop('resize');
  const report = await trial.diagnose([buildId, trustId], fixture);
  assert.equal(report.ok, true);
  assert.equal(state.methods.filter(method => method === 'Page.captureScreenshot').length, 1);
  assert.equal(state.capture.target, 'one');
  assert.equal(state.capture.subscribed, true);
  assert.deepEqual(state.capture.params, { format: 'png' });
  assert.ok(state.samples.length >= 3);
  assert.ok(state.capture.at - state.samples[1] >= 500);
  assert.ok(state.methods.indexOf('Runtime.evaluate') < state.methods.indexOf('Page.captureScreenshot'));
  assert.ok(state.methods.indexOf('Page.captureScreenshot') < state.methods.indexOf('Browser.close'));
  assert.equal(report.layout.width, 1250);
  const bytes = Buffer.from(tinyPng, 'base64');
  assert.equal(state.image, path.join(report.root, 'trial.png'));
  assert.deepEqual(fs.readFileSync(state.image), bytes);
  assert.equal(report.screenshot.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(report.screenshot.bytes, bytes.length);
  assert.doesNotMatch(JSON.stringify(report), /iVBORw0K/);
});

test('screenshot never captures an unverified, unsubscribed or newly occupied workbench', async () => {
  for (const [mode, reason] of [['stale', /identity/], ['wrongEndpoint', /blocked/], ['nonblank', /not blank/]]) {
    const { fixture, state } = desktop(mode);
    await assert.rejects(trial.diagnose([buildId, trustId], fixture), reason, mode);
    assert.equal(state.capture, undefined);
    assert.equal(fs.existsSync(state.image), false);
    assert.equal(state.live, false);
  }
});

test('screenshot rejects malformed, truncated, corrupt and oversized PNGs and never overwrites a file', async () => {
  const oversized = Buffer.from(tinyPng, 'base64');
  oversized.writeUInt32BE(100000, 16);
  oversized.writeUInt32BE(crc32(oversized.subarray(12, 29)), 29);
  const corrupt = Buffer.from(tinyPng, 'base64');
  corrupt[43] ^= 1;
  for (const png of ['private-invalid!', tinyPng.slice(0, -16), corrupt.toString('base64'),
    oversized.toString('base64'), Buffer.alloc(2 * 1024 * 1024 + 1).toString('base64')]) {
    const { fixture, state } = desktop('ok', { png });
    await assert.rejects(trial.diagnose([buildId, trustId], fixture), { message: 'invalid trial screenshot' });
    assert.equal(fs.existsSync(state.image), false);
    assert.equal(state.live, false);
    assert.equal(state.kills, 0);
  }
  const { fixture, state } = desktop('existingPng');
  await assert.rejects(trial.diagnose([buildId, trustId], fixture), /screenshot/);
  assert.equal(fs.readFileSync(state.image, 'utf8'), 'untouched');
  assert.equal(state.live, false);
});
