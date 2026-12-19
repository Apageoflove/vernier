// Read-only generation verification and one isolated GUI probe. Never run a selector transaction or another launcher.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { crc32, inflateSync } from 'node:zlib';
import { holdViews, measureViews, sampleWindow } from './desktop-views.mjs';
import { checkRecipe } from './desktop-entry.mjs';
import { desktopSpawnOptions } from './local-build.mjs';
import { child, directory, makeDirectory, readBytes, sha, stat, writeOnce } from './local-build-io.mjs';
import { verify } from './local-build-package.mjs';
import { compactBase } from './snapshot-base.mjs';
import { withLock } from './local-build-selector.mjs';

const system = 'C:\\Windows\\System32';
const powershell = system + '\\WindowsPowerShell\\v1.0';
const temp = 'E:\\agent\\codex\\tmp';
const layout = Object.freeze({
  source: 'F:\\harness\\continuation-worktree',
  base: 'F:\\harness\\trutina-workbench-20261206-final\\win-unpacked',
  store: 'F:\\harness\\trutina-launcher',
  node: 'E:\\LLMLocal\\mcp\\runtime\\node\\node.exe',
});
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const random = () => randomBytes(16).toString('hex');

/** Reject extra switches before opening the real store, including a second executable or a profile override. */
function identity(args) {
  if (args.length !== 2 || !args.every(hash)) throw Error('USAGE: desktop-trial.mjs <buildId> <trustId>');
  const [buildId, trustId] = args;
  return Object.freeze({ buildId, trustId, root: child(layout.store, 'generations/' + buildId) });
}

/** Do not inherit caller paths, proxy settings, credentials, loader options or portable configuration. */
function isolated() {
  directory(temp);
  const root = child(temp, 'trutina-trial-' + random());
  fs.mkdirSync(root);
  const create = name => makeDirectory(child(root, name));
  const home = create('home'), temporary = create('temp'), profile = create('profile');
  const unreachable = 'http://127.0.0.1:1';
  const env = {
    SystemRoot: 'C:\\Windows', windir: 'C:\\Windows', SystemDrive: 'C:', ComSpec: system + '\\cmd.exe',
    PATH: [system, powershell, path.dirname(layout.node)].join(';'), PATHEXT: '.COM;.EXE;.BAT;.CMD',
    HOME: home, USERPROFILE: home, HOMEDRIVE: 'E:', HOMEPATH: home.slice(2), TEMP: temporary, TMP: temporary, TMPDIR: temporary,
    APPDATA: create('roaming'), LOCALAPPDATA: create('local'), PORTABLE_EXECUTABLE_DIR: profile,
    HARNESS_DATA_ROOT: path.join(profile, 'trutina-data'), HARNESS_PROTECT_SYSTEM_DRIVE: '1',
    // The verified launcher strips reserved TRUTINA_* keys. Use the host's durable switch.
    HARNESS_TRUTINA_OFFLINE: '1',
      HARNESS_MAGPIE_URL: unreachable, HTTP_PROXY: unreachable, HTTPS_PROXY: unreachable, ALL_PROXY: unreachable,
    NODE_USE_ENV_PROXY: '1', NODE_DISABLE_COMPILE_CACHE: '1', PI_CODING_AGENT_DIR: create('pi'),
    XDG_CACHE_HOME: create('cache'), XDG_CONFIG_HOME: create('config'), XDG_STATE_HOME: create('state'), XDG_DATA_HOME: create('data'),
    npm_config_cache: create('npm'), npm_config_userconfig: child(root, 'config/npmrc'), npm_config_offline: 'true',
    PSModulePath: powershell + '\\Modules', PSModuleAnalysisCachePath: child(root, 'cache/ps-analysis'),
    POWERSHELL_TELEMETRY_OPTOUT: '1', DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_CLI_HOME: create('dotnet'),
    ELECTRON_CACHE: create('electron'), ELECTRON_BUILDER_CACHE: create('builder'), PLAYWRIGHT_BROWSERS_PATH: create('browsers'),
  };
  return { root, env };
}

/** Fail closed on an inaccessible process list. Never pass a PID to a system kill command. */
function instances(env) {
  const query = '$ErrorActionPreference="Stop";[Console]::OutputEncoding=[Text.Encoding]::UTF8;' +
    '$rows=@(Get-Process | Where-Object {$_.ProcessName -eq "trutina"} | Select-Object Id,Path);' +
    'ConvertTo-Json -InputObject $rows -Compress';
  const output = execFileSync(powershell + '\\powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', query],
    { cwd: system, env, encoding: 'utf8', windowsHide: true, timeout: 10000 });
  return JSON.parse(output.replace(/^\uFEFF/, '')).map(row => ({ pid: row.Id, path: row.Path }));
}

/** Throttle byte progress while full package and source checks run synchronously on the external volume. */
function validate(candidate) {
  let last = -Infinity;
  // A staged dependency set is usable only if the original builder re-derives both caller pins.
  const staged = compactBase(candidate.trustId);
  const base = stat(staged) ? staged : layout.base;
  return verify({ ...layout, base, progress(phase, bytes) {
    if (performance.now() - last >= 5000 || !bytes) {
      console.error(JSON.stringify({ phase, bytes }));
      last = performance.now();
    }
  } }, candidate);
}

/** Return a bounded, read-only snapshot from the renderer. Never serialize state, URLs with keys or conversation text. */
function snapshot() {
  const badge = document.getElementById('build-fingerprint');
  const state = window.H?.state, features = state?.settings?.features;
  if (!badge || badge.hidden || !features || state.connected !== true || document.readyState !== 'complete') return null;
  const rect = selector => {
    const box = document.querySelector(selector)?.getBoundingClientRect();
    if (!box) return null;
    return { x: box.x, y: box.y, width: box.width, height: box.height };
  };
  const stack = document.getElementById('toasts');
  const toasts = stack?.childElementCount && stack.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    ? rect('#toasts') : null;
  return {
    origin: location.origin, verified: badge.dataset.verified === 'true', shortId: badge.textContent,
    blank: location.pathname === '/' && !location.search && !location.hash && state.currentId === null &&
      state.convs?.size === 0 && state.turns?.length === 0 && state.projects?.length === 0 &&
      state.recentProjects?.length === 0 && !document.getElementById('input')?.value,
    features, layout: { width: innerWidth, height: innerHeight, scrollWidth: document.documentElement.scrollWidth,
      badge: rect('#build-fingerprint'), sidebar: rect('#sidebar'), chat: rect('#chat-view'),
      header: rect('.topbar'), toasts: toasts?.width > 0 && toasts.height > 0 ? toasts : null,
      composer: rect('#composer'), editor: rect('#composer [contenteditable="true"]') || rect('#input') },
  };
}

/** Intersections must exceed one CSS pixel on both axes. Keep only geometry from the offending frame. */
function toastViolation({ toasts, composer, header, width, height }) {
  if (!toasts) return null;
  const right = toasts.x + toasts.width, bottom = toasts.y + toasts.height;
  const covers = box => Math.min(right, box.x + box.width) - Math.max(toasts.x, box.x) > 1 &&
    Math.min(bottom, box.y + box.height) - Math.max(toasts.y, box.y) > 1;
  if (!header?.width || !header.height || covers(composer) || covers(header) ||
      toasts.x < -1 || toasts.y < -1 || right > width + 1 || bottom > height + 1) {
    return { toasts, composer, header, width, height };
  }
  return null;
}

/** Bound the encoded frame, pixel area and decompression before accepting a CDP PNG as evidence. */
function screenshotBytes(data) {
  const invalid = () => { throw Error('invalid trial screenshot'); };
  const limit = 2 * 1024 * 1024;
  if (typeof data !== 'string' || data.length > Math.ceil(limit / 3) * 4) invalid();
  const png = Buffer.from(data, 'base64');
  if (png.length < 57 || png.length > limit || png.toString('base64') !== data ||
      png.toString('hex', 0, 8) !== '89504e470d0a1a0a') invalid();
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
  if (!width || !height || width > 8192 || height > 8192 || width * height > 16777216) invalid();
  const parts = [];
  for (let pos = 8; pos + 12 <= png.length;) {
    const size = png.readUInt32BE(pos), end = pos + 8 + size;
    if (end + 4 > png.length || crc32(png.subarray(pos + 4, end)) !== png.readUInt32BE(end)) invalid();
    const kind = png.toString('latin1', pos + 4, pos + 8);
    if (pos === 8 ? kind !== 'IHDR' || size !== 13 : kind === 'IHDR') invalid();
    if (kind === 'IDAT') parts.push(png.subarray(pos + 8, end));
    if (kind === 'IEND') {
      if (size || end + 4 !== png.length || !parts.length) invalid();
      // Chromium emits non-interlaced, eight-bit samples. Each row starts with a PNG filter byte.
      const channels = [1, 0, 3, 1, 2, 0, 4][png[25]];
      if (png[24] !== 8 || !channels || png[26] || png[27] || png[28]) invalid();
      const stride = width * channels + 1, expected = stride * height;
      let pixels;
      try { pixels = inflateSync(Buffer.concat(parts), { maxOutputLength: expected }); }
      catch { invalid(); }
      if (pixels.length !== expected) invalid();
      for (let row = 0; row < expected; row += stride) if (pixels[row] > 4) invalid();
      return png;
    }
    pos = end + 4;
  }
  invalid();
}

/** Electron's inherited, NUL-framed DevTools descriptors avoid both a network listener and a Node inspector. */
function channel(app, event) {
  const [, , , input, output] = app.stdio;
  const pending = new Map();
  let next = 0, buffer = '', failure;
  const fail = reason => {
    failure ??= reason;
    for (const { reject } of pending.values()) reject(failure);
    pending.clear();
  };
  const broken = () => fail(Error('private DevTools pipe closed'));
  input.on('error', broken);
  output.on('error', broken).once('end', broken);
  app.once('exit', broken);
  output.setEncoding('utf8').on('data', chunk => {
    try {
      buffer += chunk;
      if (buffer.length > 4 * 1024 * 1024) throw Error('oversize DevTools frame');
      let end;
      while ((end = buffer.indexOf('\0')) >= 0) {
        const frame = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        if (!frame.id) { event(frame); continue; }
        const call = pending.get(frame.id);
        if (!call) continue;
        pending.delete(frame.id);
        if (frame.error) call.reject(Error('DevTools rejected ' + call.method));
        else call.resolve(frame.result);
      }
    } catch { fail(Error('invalid DevTools response')); }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    if (failure) return reject(failure);
    const id = ++next;
    const timer = setTimeout(() => fail(Error('DevTools timeout: ' + method)), 5000);
    pending.set(id, { method, resolve: value => { clearTimeout(timer); resolve(value); },
      reject: error => { clearTimeout(timer); reject(error); } });
    input.write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });
  return { send, fail, check() { if (failure) throw failure; } };
}

/** The shell logs its own backend origin before loading the workbench. Do not permit other loopback services. */
function backendOrigin(env, pid) {
  const text = readBytes(child(env.HARNESS_DATA_ROOT, 'logs/desktop.log'), 1024 * 1024).toString('utf8');
  const records = [...text.matchAll(/\[(\d+)\] backend ready at (http:\/\/127\.0\.0\.1:\d+) \(pid (\d+)\)/g)];
  if (records.length !== 1 || Number(records[0][1]) !== pid) throw Error('unconfirmed backend origin');
  return new URL(records[0][2]).origin;
}

// Display labels only. No entry in these sets authorizes a request.
const diagnosticMethods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'CONNECT', 'TRACE']);
const diagnosticTypes = new Set(['Document', 'Stylesheet', 'Image', 'Media', 'Font', 'Script', 'TextTrack', 'XHR',
  'Fetch', 'Prefetch', 'EventSource', 'WebSocket', 'Manifest', 'SignedExchange', 'Ping', 'CSPViolationReport',
  'Preflight', 'FedCM', 'Other']);
const diagnosticPaths = new Set(['/', '/api/chat/events', '/api/chat/bootstrap', '/api/chat/desktop-update/offer',
  '/api/chat/models/refresh', '/api/chat/providers', '/api/chat/conversations', '/api/chat/settings',
  '/api/chat/projects', '/api/chat/projects/check', '/api/chat/files/suggest', '/api/chat/assistant',
  '/api/chat/automation', '/api/chat/mission-control/actions', '/api/chat/learning/replay', '/api/chat/learning/runs',
  '/api/chat/plugins', '/api/chat/storage', '/api/chat/memory', '/api/chat/worktrees', '/api/folders']);

/** Return null for permitted requests, otherwise a fixed rejection label safe to log. */
export function requestRefusal(origin, url, request, resourceType, readingSettings = false) {
  if (!origin || url.origin !== origin) return 'origin';
  if (url.username || url.password) return 'credentials';
  if (['GET', 'HEAD'].includes(request.method) && (resourceType !== 'Document' || url.pathname === '/')) return null;
  // CDP can classify the workbench's fetch subscription as XHR. Only this exact POST may subscribe.
  const listing = readingSettings && url.pathname === '/api/chat/settings-resources/list';
  if (!listing && url.pathname !== '/api/chat/events') return 'path';
  if (request.method !== 'POST') return 'method';
  if (resourceType !== 'Fetch' && resourceType !== 'XHR') return 'type';
  if (request.url !== origin + url.pathname) return 'url';
  const headers = Object.create(null);
  for (const [key, value] of Object.entries(request.headers ?? {})) {
    const name = key.toLowerCase();
    if (name in headers || typeof value !== 'string') return 'header.invalid';
    headers[name] = value;
  }
  if (headers.accept !== (listing ? '*/*' : 'text/event-stream')) return 'header.accept';
  if (headers['content-type'] !== 'application/json') return 'header.content-type';
  if (headers.origin !== undefined && headers.origin !== origin) return 'header.origin';
  if (headers['sec-fetch-site'] !== undefined && headers['sec-fetch-site'] !== 'same-origin') return 'header.sec-fetch-site';
  if (headers['sec-fetch-mode'] === 'navigate') return 'header.sec-fetch-mode';
  if (headers['sec-fetch-dest'] && headers['sec-fetch-dest'] !== 'empty') return 'header.sec-fetch-dest';
  if (request.postData == null) return 'postData.missing';
  if (typeof request.postData !== 'string') return 'postData.invalid';
  // No grant, identifier, mutation or alternate serialization is part of the listing contract.
  if (listing) return ['{"kind":"general"}','{"kind":"role"}','{"kind":"policy"}'].includes(request.postData)
    ? null : 'postData.invalid';
  const cursor = /^\{"since":(0|[1-9][0-9]{0,15})\}$/.exec(request.postData);
  return cursor && Number.isSafeInteger(Number(cursor[1])) ? null : 'postData.invalid';
}

/** Hash only the parsed pathname so an operator can match it without the host, query or fragment. */
function blockedRequest(origin, url, request, resourceType, reason) {
  const method = diagnosticMethods.has(request.method) ? request.method : 'unknown';
  const type = diagnosticTypes.has(resourceType) ? resourceType : 'unknown';
  const source = !origin ? 'unset' : url.origin === origin ? 'same' : 'cross';
  const route = diagnosticPaths.has(url.pathname) ? url.pathname :
    'unknown:sha256:' + createHash('sha256').update(url.pathname).digest('hex').slice(0, 12);
  return Error(`blocked unexpected network request method=${method} type=${type} origin=${source} path=${route} reason=${reason}`);
}

/** Attach only to this generation's loading page and install request interception before sending the ACK. */
async function observe(pipe, loading, alive) {
  const deadline = performance.now() + 15000;
  for (;;) {
    alive();
    const { targetInfos } = await pipe.send('Target.getTargets');
    const pages = targetInfos.filter(target => target.type === 'page');
    if (pages.length > 1) throw Error('unexpected GUI targets');
    if (pages.length && pages[0].url === loading) {
      const { sessionId } = await pipe.send('Target.attachToTarget', { targetId: pages[0].targetId, flatten: true });
      if (!sessionId) throw Error('no private GUI session');
      for (const domain of ['Runtime', 'Log', 'Network']) await pipe.send(domain + '.enable', {}, sessionId);
      await pipe.send('Network.setBlockedURLs', { urls: ['https://*', 'ws://*', 'wss://*', 'ftp://*'] }, sessionId);
      await pipe.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, sessionId);
      return sessionId;
    }
    if (performance.now() >= deadline) throw Error('loading page timeout');
    await delay(100);
  }
}

/** Compare the whole receipt twice, including the independent hashes from the verified package. */
function receipt(file, expected) {
  if (stat(file + '.ready')) throw Error('unexpected ready file');
  const bytes = readBytes(file, 4096);
  if (!bytes.equals(Buffer.from(JSON.stringify(expected)))) throw Error('trial receipt mismatch');
}

/** Close through the private pipe first. A forced stop uses only the live ChildProcess handle created here. */
async function stop(app, pipe) {
  const start = performance.now();
  let closeAck = 'not-sent', requested = false;
  const report = shutdown => ({ shutdown, exitCode: app.exitCode ?? null, closeAck,
    elapsedMs: Math.round(performance.now() - start) });
  const running = () => app.pid && app.exitCode === null && app.signalCode === null;
  if (!running()) return report('exited');
  if (pipe) {
    try {
      pipe.check();
      requested = true;
      await pipe.send('Browser.close');
      closeAck = 'received';
    } catch (error) {
      if (requested) closeAck = error.message === 'private DevTools pipe closed' ? 'closed' :
        error.message === 'DevTools timeout: Browser.close' ? 'timeout' : 'rejected';
    }
    // Electron may tear down CDP before the process exits. Include the ACK wait in the grace period.
    while (running() && performance.now() - start < 6500) await delay(100);
  }
  if (!running()) {
    return report(requested && app.exitCode === 0 && app.signalCode === null ? 'closed' : 'exited');
  }
  if (!app.kill()) throw Error('unable to stop owned trial process');
  for (let i = 0; i < 30 && running(); i++) await delay(100);
  if (running()) throw Error('owned trial process still running');
  return report('forced');
}

/** Resize only the live child process's visible top-level main window. The fixture never executes this path. */
function resizeOwnedWindow(app, exe, root, env, width) {
  if (process.platform !== 'win32' || !Number.isSafeInteger(app.pid) || app.pid <= 0 ||
      app.exitCode !== null || app.signalCode !== null || ![1280, 880].includes(width)) throw Error('invalid trial resize');
  const script = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class TrialWindow {
    [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int w, int h, uint flags);
}
'@
$process = [Diagnostics.Process]::GetProcessById([int]$env:TRIAL_PID)
$handle = $process.Handle
$window = $process.MainWindowHandle
[uint32]$owner = 0
if ($window -eq [IntPtr]::Zero -or $process.MainModule.FileName -ine $env:TRIAL_EXE -or
    -not [TrialWindow]::IsWindowVisible($window) -or $process.HasExited) { throw 'unowned main window' }
if ([TrialWindow]::SetThreadDpiAwarenessContext([IntPtr](-4)) -eq [IntPtr]::Zero) { throw 'no DPI context' }
$dpi = [TrialWindow]::GetDpiForWindow($window)
if ($dpi -lt 48 -or $dpi -gt 768) { throw 'invalid window DPI' }
$w = [int][Math]::Round([int]$env:TRIAL_WIDTH * $dpi / 96.0)
$h = [int][Math]::Round(820 * $dpi / 96.0)
if (-not [TrialWindow]::GetWindowThreadProcessId($window,[ref]$owner) -or $owner -ne $process.Id -or
    $process.HasExited) { throw 'trial ended' }
# SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER
if (-not [TrialWindow]::SetWindowPos($window,[IntPtr]::Zero,0,0,$w,$h,0x216)) { throw 'resize refused' }
$rect = New-Object TrialWindow+Rect
if (-not [TrialWindow]::GetWindowRect($window,[ref]$rect) -or $process.HasExited -or
    $rect.Right - $rect.Left -ne $w) { throw 'resize not confirmed' }
[Console]::Write($env:TRIAL_WIDTH)
`;
  try {
    const output = execFileSync(powershell + '\\powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive',
      '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { cwd: root, windowsHide: true, timeout: 8000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...env, TRIAL_PID: String(app.pid), TRIAL_EXE: exe, TRIAL_WIDTH: String(width) }, encoding: 'utf8', maxBuffer: 16384 });
    if (output.trim() === String(width)) return { width };
  } catch { /* Keep process paths and PowerShell diagnostics out of the public receipt. */ }
  throw Error('owned trial window resize refused');
}

/** No fallback build, handoff, or pending/current/previous updates are allowed during the trial. */
async function run(candidate, fixture, views) {
  const { root, env } = isolated();
  const runtime = fixture ?? { verify: validate, instances, launch: spawn };
  const empty = () => {
    const list = runtime.instances(env);
    if (!Array.isArray(list) || list.length) throw Error('another desktop or backend is running');
  };
  empty();
  const verified = runtime.verify(candidate);
  if (!verified || Object.keys(candidate).some(key => verified[key] !== candidate[key]) ||
      !['shell', 'backend', 'renderer'].every(key => hash(verified.components?.[key]))) throw Error('generation identity mismatch');
  const { buildId, trustId } = candidate;
  const nonce = random(), id = { buildId, nonce };
  const receipts = makeDirectory(child(fixture ? root : layout.store, 'receipts'));
  const file = child(receipts, nonce + '.json');
  const expected = { ...id, ...verified.components };
  const exe = child(candidate.root, 'trutina.exe');
  const args = ['--remote-debugging-pipe', '--disable-background-networking', '--disable-component-update',
    '--disable-breakpad', '--disable-crash-reporter', '--disable-sync', '--disable-extensions', '--no-first-run',
    '--disable-gpu-shader-disk-cache', '--no-default-browser-check',
    '--proxy-server=http://127.0.0.1:1', '--proxy-bypass-list=<-loopback>;127.0.0.1',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--user-data-dir=' + child(root, 'chromium')];
  empty();
  directory(env.PORTABLE_EXECUTABLE_DIR);
  if (fs.readdirSync(env.PORTABLE_EXECUTABLE_DIR).length || stat(file) || stat(file + '.ready')) throw Error('trial profile or receipt not fresh');
  const challenge = { TRUTINA_BUILD_ID: buildId, TRUTINA_BOOT_NONCE: nonce, TRUTINA_BOOT_RECEIPT: file };
  const app = runtime.launch(exe, args, { ...desktopSpawnOptions(env, challenge, root),
    shell: false, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  let pipe, session, origin, failed, acknowledged = false, subscribed = false, readingSettings = false, result;
  const errors = [];
  app.on('error', () => { failed ??= Error('trial spawn failed'); });
  const alive = () => {
    if (failed) throw failed;
    if (!Number.isSafeInteger(app.pid) || app.pid <= 0 || app.exitCode !== null || app.signalCode !== null) throw Error('trial exited');
    pipe?.check();
  };
  const owned = () => {
    alive();
    const rows = runtime.instances(env);
    if (!rows.some(row => row.pid === app.pid) || rows.some(row => !path.isAbsolute(row.path) || path.relative(exe, row.path))) {
      throw Error('unconfirmed trial process');
    }
  };
  try {
    alive();
    pipe = channel(app, ({ method, params, sessionId }) => {
      if (session && sessionId !== session) return;
      if (method === 'Fetch.requestPaused') {
        const { requestId, request, resourceType } = params;
        const url = new URL(request.url);
        if (acknowledged && !origin && resourceType === 'Document') origin = backendOrigin(env, app.pid);
        const refusal = requestRefusal(origin, url, request, resourceType, readingSettings && subscribed && acknowledged);
        const permit = refusal === null;
        if (permit && request.method === 'POST' && url.pathname === '/api/chat/events') subscribed = true;
        const action = permit ? pipe.send('Fetch.continueRequest', { requestId }, sessionId)
          : pipe.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, sessionId);
        if (!permit) failed ??= blockedRequest(origin, url, request, resourceType, refusal);
        action.catch(pipe.fail);
      }
      if (method === 'Runtime.exceptionThrown' || (method === 'Runtime.consoleAPICalled' && ['error', 'assert'].includes(params.type)) ||
          (method === 'Log.entryAdded' && params.entry.level === 'error')) {
        // Keep locations only. Console arguments, URL fragments and exception text may carry credentials.
        const line = params.exceptionDetails?.lineNumber ?? params.entry?.lineNumber ?? params.stackTrace?.callFrames?.[0]?.lineNumber;
        if (errors.length < 32) errors.push({ method, line: Number.isInteger(line) ? line : null });
      }
    });
    const loading = pathToFileURL(child(candidate.root, 'resources/app.asar/pages/loading.html')).href;
    const until = performance.now() + 60000;
    while (!stat(file)) {
      alive();
      if (performance.now() >= until) throw Error('trial receipt timeout');
      await delay(100);
    }
    const received = performance.now();
    receipt(file, expected);
    session = await observe(pipe, loading, alive);
    owned();
    const again = runtime.verify(candidate);
    if (Object.keys(candidate).some(key => again[key] !== candidate[key]) ||
        Object.keys(verified.components).some(key => again.components[key] !== verified.components[key])) throw Error('trial inputs changed');
    owned();
    receipt(file, expected);
    if (performance.now() - received >= 85000) throw Error('trial ACK deadline exceeded');
    writeOnce(file + '.ready', JSON.stringify(id));
    acknowledged = true;
    const deadline = performance.now() + 50000;
    // The loading document is replaced after the ACK. Its JS context can disappear mid-evaluation.
    while (!subscribed) {
      alive();
      if (performance.now() >= deadline) throw Error('GUI subscription timeout');
      await delay(100);
    }
    const inspect = async () => {
      alive();
      const response = await pipe.send('Runtime.evaluate', { expression: '(' + snapshot.toString() + ')()', returnByValue: true }, session);
      alive();
      if (response.exceptionDetails) throw Error('GUI snapshot failed');
      return response.result.value;
    };
    let previous, stableSince, firstViolation;
    for (;;) {
      if (performance.now() > deadline) throw Error('GUI timeout');
      const value = await inspect();
      if (value) {
        const { verified: ok, shortId, features, layout: boxes } = value;
        if (!origin || !subscribed || value.origin !== origin || ok !== true || shortId !== buildId.slice(0, 8)) throw Error('GUI identity mismatch');
        if (value.blank !== true) throw Error('trial workbench not blank');
        const flags = ['promptCacheLayers', 'conversationStatus', 'expertCards', 'turnReview', 'deliverySummary',
          'queueBar', 'taskMonitor', 'clarifyButtons', 'planGate'];
        if (!flags.every(key => typeof features?.[key] === 'boolean')) throw Error('missing GUI switches');
        if (!boxes?.width || !boxes.height || !boxes.composer?.width || !boxes.badge?.height) throw Error('missing GUI layout');
        // A notice can expire before the layout stabilizes. Never clear a sampled obstruction.
        firstViolation ??= toastViolation(boxes);
        const current = JSON.stringify(value);
        if (current !== previous) {
          previous = current;
          stableSince = performance.now();
        }
        if (performance.now() - stableSince < 500) {
          await delay(130);
          continue;
        }
        owned();
        const { data } = await pipe.send('Page.captureScreenshot', { format: 'png' }, session);
        // Discard a frame if navigation, a new conversation or layout changes raced the capture.
        if (JSON.stringify(await inspect()) !== current) throw Error('trial screenshot changed');
        const png = screenshotBytes(data);
        try { writeOnce(child(root, 'trial.png'), png); }
        catch { throw Error('trial screenshot write refused'); }
        result = { buildId, trustId, shortId, root, pid: app.pid, components: verified.components,
          screenshot: { file: 'trial.png', bytes: png.length, sha256: sha(png) },
          features: Object.fromEntries(flags.map(key => [key, features[key]])), layout: boxes, errors };
        if (firstViolation) result.toastViolation = firstViolation;
        break;
      }
      previous = undefined;
      await delay(150);
    }
    // The original probe must stand on its own. Do not interact with a failed first frame.
    if (views && !result.toastViolation && !errors.length && Object.values(result.features).every(Boolean) &&
        result.layout.scrollWidth <= result.layout.width + 1 && ['badge', 'sidebar', 'chat', 'composer', 'editor'].every(key => {
          const box = result.layout[key];
          return box && box.width > 0 && box.height > 0 && box.x >= -1 && box.y >= -1 &&
            box.x + box.width <= result.layout.width + 1 && box.y + box.height <= result.layout.height + 1;
        })) {
      owned();
      /** Keep the existing request refusal and fail the extended run on renderer errors. */
      function check() {
        alive();
        if (errors.length) throw Error('desktop view console error');
      }
      /** Reuse the same bounded decoder and write-once root as the first screenshot. */
      function save(name, data) {
        check();
        if (!/^view-[a-z0-9-]+\.png$/.test(name)) throw Error('invalid view screenshot name');
        const png = screenshotBytes(data);
        try { writeOnce(child(root, name), png); }
        catch { throw Error('desktop view screenshot write refused'); }
        return { file: name, bytes: png.length, sha256: sha(png), width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
      }
      result.views = await measureViews({
        send(method, params) { check(); return pipe.send(method, params, session); },
        browser(method, params) { check(); return pipe.send(method, params); },
        origin, shortId: result.shortId, check, save,
        progress: frame => {
              readingSettings = ['settings-general','settings-agents','settings-supervisor'].includes(frame.stage);
              console.error(JSON.stringify(frame));
            },
        nativeResize: fixture ? undefined : width => {
          owned();
          const resized = resizeOwnedWindow(app, exe, root, env, width);
          owned();
          return resized;
        },
      });
      owned();
      if (views.hold && result.views.ok) {
        // During a human trial return one safety bit. Never screenshot or return the operator's draft.
        const expression = '(' + sampleWindow.toString() + ')(' + JSON.stringify(origin) + ',' + JSON.stringify(result.shortId) + ').safe';
        await holdViews({ seconds: views.hold, pid: app.pid, check,
          notify: value => console.error(JSON.stringify(value)),
          async inspect() {
            const answer = await pipe.send('Runtime.evaluate', { expression, returnByValue: true }, session);
            return !answer.exceptionDetails && answer.result?.value === true;
          },
        });
        owned();
        result.views.manual = { pid: app.pid, seconds: views.hold };
      }
    }
  } finally {
    const shutdown = await stop(app, pipe);
    if (result) Object.assign(result, shutdown);
  }
  empty();
  if (failed) throw failed;
  const boxes = result.layout;
  result.ok = !result.toastViolation && Object.values(result.features).every(enabled => enabled === true) &&
    !errors.length && result.shutdown === 'closed' && boxes.scrollWidth <= boxes.width + 1 &&
    ['badge', 'sidebar', 'chat', 'composer', 'editor'].every(key => {
      const box = boxes[key];
      return box && box.width > 0 && box.height > 0 && box.x >= -1 && box.y >= -1 &&
        box.x + box.width <= boxes.width + 1 && box.y + box.height <= boxes.height + 1;
    });
  if (views) result.ok = result.ok && result.views?.ok === true;
  return result;
}

/** A fixture supplies only inert operations. It cannot select the real executable, lock, store or receipt path. */
export async function diagnose(args, fixture) {
  const views = args[2] === '--views' && (args.length === 3 ||
    args.length === 4 && typeof args[3] === 'string' && /^--hold=(?:[1-9]|[1-9][0-9]|1[01][0-9]|120)$/.test(args[3]))
    ? { hold: args.length === 4 ? Number(args[3].slice(7)) : 0 } : undefined;
  const candidate = identity(views ? args.slice(0, 2) : args);
  if (fixture) return run(candidate, fixture, views);
  if (process.platform !== 'win32' || path.relative(process.execPath, layout.node) ||
      path.relative(import.meta.dirname, path.join(layout.source, 'scripts'))) throw Error('unexpected diagnostic runtime');
  checkRecipe();
  directory(layout.store);
  if (!stat(child(layout.store, 'local-build-lock.sqlite'))?.isFile()) throw Error('missing prepared store lock');
  return withLock(layout.store, () => run(candidate, undefined, views));
}

if (import.meta.main) {
  const heartbeat = setInterval(() => console.error('Waiting for isolated desktop trial'), 10000);
  try {
    const report = await diagnose(process.argv.slice(2));
    console.log(JSON.stringify(report));
    if (!report.ok) process.exitCode = 1;
  } catch (error) {
    console.error(JSON.stringify({ error: error.message }));
    process.exitCode = 1;
  } finally {
    clearInterval(heartbeat);
  }
}
