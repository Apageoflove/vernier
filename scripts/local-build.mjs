// Fixed-path Windows launcher and testable trial protocol. No candidate CLI arguments or shell dispatch.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { checkVerifierFiles, child, directory, makeDirectory, readBytes, stat, verifiedInstances, verifierPins, verifierReply, writeOnce } from './local-build-io.mjs';
import { inspect, prepare, prepareBoot, prepareVerifiedBoot, resume } from './local-build-package.mjs';
import { repair, save, status, withLock } from './local-build-selector.mjs';

const installed = Object.freeze({
  source: path.resolve('F:/harness/continuation-worktree'),
  base: path.resolve('F:/harness/trutina-workbench-20261206-final/win-unpacked'),
  store: path.resolve('F:/harness/trutina-launcher'),
  node: path.resolve('E:/LLMLocal/mcp/runtime/node/node.exe'),
});

/** Read process images and main-window presence without collecting titles or command lines. */
function instances() {
  const query = '$ErrorActionPreference="Stop";[Console]::OutputEncoding=[Text.Encoding]::UTF8;' +
    '$rows=@(Get-Process | Where-Object {$_.ProcessName -eq "trutina"} | ' +
    'Select-Object Id,Path,@{Name="Visible";Expression={$_.MainWindowHandle.ToInt64() -ne 0}});' +
    'ConvertTo-Json -InputObject $rows -Compress';
  const text = execFileSync('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', query],
    { windowsHide: true, encoding: 'utf8', timeout: 10000 });
  return JSON.parse(text.replace(/^\uFEFF/, '')).map(row => ({ pid: row.Id, path: row.Path, visible: row.Visible === true }));
}

/** Keep relative driver writes and machine-wide cache paths outside the immutable generation. */
export function desktopSpawnOptions(inherited, challenge, root = path.normalize('E:/agent/codex/tmp/trutina-desktop/temp')) {
  if (!/^E:\\agent\\codex\\tmp\\/i.test(root)) throw new Error('unsafe directory for desktop launch');
  makeDirectory(root);
  // Each launch gets two empty siblings. Neither name discloses the receipt nonce.
  const cwd = fs.mkdtempSync(child(root, 'work-'));
  const programData = fs.mkdtempSync(child(root, 'program-data-'));
  directory(cwd);
  directory(programData);
  const env = { ...inherited };
  for (const key of Object.keys(env)) {
    if (/^(TRUTINA_|HARNESS_LOCAL_RELEASE_|HARNESS_DESKTOP_BACKEND$|NODE_OPTIONS$|NODE_PATH$|ELECTRON_RUN_AS_NODE$|ProgramData$|ALLUSERSPROFILE$)/i.test(key)) {
      delete env[key];
    }
  }
  return { cwd, windowsHide: false, env: { ...env, ...challenge, ProgramData: programData, ALLUSERSPROFILE: programData } };
}

/** Inherit the profile prepared by the stable wrapper, never a prior challenge or executable override. */
function launch(exe, challenge) {
  const app = spawn(exe, [], { ...desktopSpawnOptions(process.env, challenge),
    shell: false, detached: true, stdio: 'ignore' });
  app.once('error', error => { app.launchError = error; });
  return app;
}

const windows = { instances, launch, timeoutMs: 120000 };

/** Only a freshly generated 128-bit nonce can determine the receipt filename. */
function receipt(store, nonce) {
  if (!/^[a-f0-9]{32}$/.test(nonce)) throw new Error('invalid nonce');
  return child(store, 'receipts/' + nonce + '.json');
}

/** Strict UTF-8, bounded size and exact fields for both sides of the handshake. */
function match(file, expected) {
  let data;
  try {
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readBytes(file, 8192)));
  } catch (cause) {
    throw new Error('invalid boot receipt', { cause });
  }
  if (!data || Object.keys(data).length !== Object.keys(expected).length ||
      Object.entries(expected).some(([key, value]) => data[key] !== value)) {
    throw new Error('boot receipt mismatch');
  }
}

/** Refuse any unrecognized process, including an orphaned backend or another generation. */
function owns(list, exe, pid) {
  return list.some(row => row.pid === pid) &&
    list.every(row => row.path && path.isAbsolute(row.path) && path.relative(exe, row.path) === '');
}

/** An exit, including exit code zero, cannot authenticate a trial. */
function alive(app) {
  if (app.launchError) throw app.launchError;
  if (!app.pid || app.exitCode !== null || app.signalCode !== null) throw new Error('trial process exited before ready');
}

/** A local policy is optional. Only the canonical, revalidated JSON may enter a child environment. */
function start(runtime, exe, challenge, candidate) {
  const policy = candidate.checkStart();
  return runtime.launch(exe, policy === undefined ? challenge : { ...challenge, TRUTINA_RELAY_POLICY: policy });
}

/** A second instance can request focus only. It never produces ready or changes selection. */
async function activate(runtime, exe, challenge, current, candidate, store) {
  const existing = receipt(store, current.nonce);
  const identity = { buildId: current.buildId, nonce: current.nonce };
  match(existing, { ...identity, ...candidate.components });
  match(existing + '.ready', identity);
  const app = start(runtime, exe, challenge, candidate);
  try {
    const until = performance.now() + Math.min(runtime.timeoutMs, 15000);
    while (!app.launchError && app.exitCode === null && app.signalCode === null && performance.now() < until) {
      await delay(50);
    }
    if (app.launchError || app.exitCode !== 0 || stat(challenge.TRUTINA_BOOT_RECEIPT) ||
        !owns(runtime.instances(), exe, current.pid)) throw new Error('running instance activation unconfirmed');
    return { action: 'activation-requested', buildId: current.buildId, pid: current.pid };
  } finally {
    if (app.pid && app.exitCode === null && !app.signalCode) app.kill();
  }
}

/** Preserve the general-purpose Node scan and process policy for the original command. */
export async function boot(layout, trustId, runtime) {
  return bootWith(layout, trustId, runtime);
}

/** Only the installed four-script builder may invoke this separately pinned, single-file tool. */
function verifiedBoot(layout, trustId, runtime) {
  if (runtime !== windows || path.relative(child(installed.store, 'builders/' + trustId), import.meta.dirname)) {
    throw new Error('untrusted verified boot location');
  }
  const source = child(installed.source, 'scripts/verified-package.cs');
  const bin = child(installed.store, 'verifiers/' + verifierPins.executable);
  const temp = path.resolve('E:/agent/codex/tmp/trutina-desktop/temp');
  directory(temp);
  checkVerifierFiles(source, bin, verifierPins);
  /** Revalidate for each scan and process query, with no inherited CLR hooks or candidate cwd. */
  function invoke(args, input) {
    const exe = checkVerifierFiles(source, bin, verifierPins);
    const result = spawnSync(exe, args, {
      cwd: bin, input, shell: false, windowsHide: true, encoding: 'utf8', timeout: 20000, maxBuffer: 65536,
      env: { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', PATH: 'C:\\Windows\\System32',
        TEMP: temp, TMP: temp, USERPROFILE: temp, LOCALAPPDATA: temp, APPDATA: temp },
    });
    checkVerifierFiles(source, bin, verifierPins);
    return verifierReply(result, args[0] === 'instances');
  }
  return bootVerified(layout, trustId, { ...runtime, instances: () => verifiedInstances(invoke) }, invoke);
}

/** Keep the original command fail-closed. Only this strategy can retire an interrupted nonce. */
export async function bootVerified(layout, trustId, runtime, invoke) {
  if (typeof invoke !== 'function') throw new Error('missing trusted verifier');
  return bootWith(layout, trustId, runtime, invoke);
}

/** Only a matching, still uncommitted challenge may be abandoned. Never promote its receipt. */
function checkPending(store, state, candidate) {
  const item = state.pending;
  if (item.buildId !== candidate.buildId || typeof item.nonce !== 'string' || Object.keys(item).length !== 2 ||
      [state.current, state.previous].some(pin => pin?.nonce === item.nonce)) throw new Error('pending trial mismatch');
  const file = receipt(store, item.nonce);
  if (stat(path.dirname(file))) directory(path.dirname(file));
  if (stat(file + '.ready')) throw new Error('unexpected ready file for pending trial');
  if (stat(file)) match(file, { ...item, ...candidate.components });
}

/** Hold the lock until selection, read-back and the final ready barrier have all completed. */
async function bootWith(layout, trustId, runtime, invoke) {
  const { store } = layout;
  layout.progress?.('lock');
  return withLock(store, async () => {
    layout.progress?.('selector');
    let before = status(store);
    const interrupted = before.pending;
    /** Check the same revision and process boundary before every recovery write. */
    function idle() {
      if (runtime.instances().length) throw new Error('desktop or backend still running');
      if (JSON.stringify(status(store)) !== JSON.stringify(before)) throw new Error('selector changed during recovery');
    }
    if (interrupted) {
      if (!invoke) throw new Error('interrupted pending trial; inspect and explicitly discard its nonce');
      idle();
      const expected = inspect(layout);
      if (expected.trustId !== trustId) throw new Error('unapproved base or builder');
      checkPending(store, before, expected);
    }
    const candidate = invoke ? prepareVerifiedBoot(layout, trustId, invoke, { idle, state: before }) : prepareBoot(layout, trustId);
    if (interrupted) {
      const fresh = inspect(layout);
      if (fresh.trustId !== trustId || fresh.buildId !== candidate.buildId) throw new Error('inputs changed before pending clearance');
      checkPending(store, before, candidate);
      candidate.checkStart();
      idle();
      before = save(store, before, { ...before, pending: null });
      candidate.recovery = ['interrupted-pending', candidate.recovery].filter(Boolean).join('+');
    }
    if (candidate.recovery) layout.progress?.('recovery:' + candidate.recovery);
    const { buildId, root, components } = candidate;
    const exe = child(root, 'trutina.exe');
    const nonce = randomBytes(16).toString('hex');
    const identity = { buildId, nonce };
    makeDirectory(child(store, 'receipts'));
    const file = receipt(store, nonce);
    if (stat(file) || stat(file + '.ready')) throw new Error('receipt already exists');
    const challenge = { TRUTINA_BUILD_ID: buildId, TRUTINA_BOOT_NONCE: nonce, TRUTINA_BOOT_RECEIPT: file };
    layout.progress?.('instances');
    const running = runtime.instances();
    if (running.length) {
      if (candidate.recovery || before.current?.buildId !== buildId || !owns(running, exe, before.current.pid)) {
        throw new Error('another desktop or backend is running; save and close it before switching');
      }
      return activate(runtime, exe, challenge, before.current, candidate, store);
    }

    layout.progress?.('pending');
    const pending = save(store, before, { ...before, pending: identity });
    let app;
    let committed;
    try {
      layout.progress?.('launch');
      app = start(runtime, exe, challenge, candidate);
      const until = performance.now() + runtime.timeoutMs;
      layout.progress?.('receipt');
      while (!stat(file)) {
        layout.progress?.('receipt');
        alive(app);
        if (performance.now() >= until) throw new Error('boot receipt timeout');
        await delay(50);
      }
      alive(app);
      match(file, { ...identity, ...components });
      // The candidate cannot authorize itself, even if it wrote an otherwise valid receipt.
      candidate.checkTrial();
      match(file, { ...identity, ...components });
      const rows = runtime.instances();
      if (stat(file + '.ready') || !owns(rows, exe, app.pid)) {
        throw new Error('unexpected ready file or unrecognized running instance');
      }
      // Only a fresh launch needs its own window. A selected instance may be waiting in the tray.
      if (rows.find(row => row.pid === app.pid)?.visible !== true) {
        throw new Error('trial process has no visible main window');
      }
      candidate.checkStart();
      alive(app);
      const current = { ...identity, ...components, pid: app.pid, selectedAt: new Date().toISOString() };
      const previous = before.current?.buildId === buildId ? before.previous : before.current;
      layout.progress?.('commit');
      committed = save(store, pending, { ...pending, pending: null, current, previous });
      alive(app);
      writeOnce(file + '.ready', JSON.stringify(identity));
      app.unref();
      return { ...candidate, action: 'ready', pid: app.pid, revision: committed.revision };
    } catch (error) {
      if (app?.pid && app.exitCode === null && !app.signalCode) app.kill();
      // Never overwrite a conflicting revision or silently pick an older executable.
      save(store, committed ?? pending, before);
      throw error;
    }
  });
}

/** Explicit interruption acknowledgement never launches or promotes a pending generation. */
export async function discard(layout, nonce, runtime) {
  return withLock(layout.store, () => {
    const before = status(layout.store);
    if (!before.pending || before.pending.nonce !== nonce) throw new Error('pending nonce mismatch');
    if (runtime.instances().length) throw new Error('desktop or backend still running');
    return save(layout.store, before, { ...before, pending: null });
  });
}

/** No environment-based source paths, alternate runtime flags, or arbitrary argument forwarding. */
async function main(args, layout, runtime) {
  const [action, argument, buildId] = args;
  const usage = 'local-build.mjs inspect | status | prepare <trustId> | resume <trustId> <buildId> | boot <trustId> | discard <nonce> | repair';
  if (args.length === 1 && action === '--help') return { usage };
  const { store } = layout;
  const digest = /^[a-f0-9]{64}$/;
  if (args.length === 1) {
    if (action === 'inspect') return inspect(layout);
    if (action === 'status') return status(store);
    if (action === 'repair') return withLock(store, () => repair(store));
  }
  if (args.length === 2) {
    if (action === 'discard' && /^[a-f0-9]{32}$/.test(argument)) return discard(layout, argument, runtime);
    if (digest.test(argument)) {
      if (action === 'prepare') return withLock(store, () => prepare(layout, argument));
      if (action === 'boot') return boot(layout, argument, runtime);
      if (action === 'verified-boot') return verifiedBoot(layout, argument, runtime);
    }
  }
  if (args.length === 3 && action === 'resume' && digest.test(argument) && digest.test(buildId)) {
    return withLock(store, () => {
      const state = status(store);
      if ([state.current, state.previous, state.pending].some(pin => pin?.buildId === buildId)) {
        throw new Error('selector already references this generation');
      }
      return resume(layout, argument, buildId);
    });
  }
  throw Object.assign(new Error(usage), { code: 'USAGE' });
}

/** Stable error families for the wrapper. Preserve the underlying diagnostic for repair. */
function category(error) {
  if (error.code === 'USAGE') return 'USAGE';
  if (error.code === 'ENOSPC' || error.errcode === 13) return 'DISK_FULL';
  if (error.code === 'ETIMEDOUT') return 'TIMEOUT';
  const families = [
    [/routing\.json/i, 'ROUTING'], [/locked|busy/i, 'LOCKED'], [/trust|recipe|approved/i, 'TRUST'],
    [/timeout/i, 'TIMEOUT'], [/incomplete generation/i, 'INCOMPLETE'], [/sealed generation|already sealed/i, 'SEALED'],
    [/pending trial|pending nonce/i, 'PENDING'], [/recovery|selector|database/i, 'SELECTOR'],
    [/running|activation/i, 'RUNNING'], [/receipt|trial process|ready file/i, 'HANDSHAKE'],
    [/unsafe|link or file/i, 'UNSAFE_PATH'], [/changed|resume ID/i, 'INPUT_CHANGED'],
    [/damaged|mismatch|missing|oversize/i, 'INTEGRITY'],
  ];
  return families.find(([pattern]) => pattern.test(error.message))?.[1] ?? 'IO';
}

/** One JSON result on stdout. Emit phase changes and five-second progress on stderr, including synchronous scans. */
export async function runCli(args, { layout = installed, runtime = windows, stdout = console.log,
  stderr = console.error, now = () => performance.now() } = {}) {
  const began = now();
  let phase, previous = began;
  /** Timers alone cannot report progress during synchronous file hashing. */
  function progress(next, bytes) {
    const at = now();
    if (next === phase && at - previous < 5000) return;
    phase = next;
    previous = at;
    stderr(JSON.stringify({ type: 'progress', phase, bytes, elapsedMs: Math.round(at - began) }));
  }
  try {
    progress('start');
    if (runtime === windows && (layout !== installed || process.platform !== 'win32' ||
        path.relative(installed.node, process.execPath) !== '') && args[0] !== '--help') {
      throw new Error('use the approved Windows Node runtime');
    }
    const result = await main(args, { ...layout, progress }, runtime);
    progress('done');
    stdout(JSON.stringify(result));
    return 0;
  } catch (error) {
    stderr(JSON.stringify({ type: 'error', code: category(error), phase, error: error.message }));
    return 1;
  }
}

if (import.meta.main) process.exitCode = await runCli(process.argv.slice(2));
