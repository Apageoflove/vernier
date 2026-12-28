'use strict';
/* Backend child process: spawn per the HARNESS_READY protocol, log stderr, restart with backoff, stop via stdin close. */
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const READY_RE = /^HARNESS_READY (\S+)\s*$/;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const LOG_LIMIT = 5 * 1024 * 1024;

/** Only the pinned desktop uses this scratch tree. Never accept arbitrary inherited temp destinations. */
function managedScratch(platform, env, appRoot) {
  const managed = platform === 'win32' && appRoot && /^[a-f0-9]{64}$/.test(env.TRUTINA_BUILD_ID || '');
  const profile = env.PORTABLE_EXECUTABLE_DIR || '';
  if (![profile, env.HARNESS_DATA_ROOT, env.TRUTINA_RUNTIME_SCRATCH].some(dir => /trutina-trial/i.test(dir))) {
    return managed ? path.win32.resolve('E:/agent/codex/tmp/trutina-desktop') : null;
  }
  const match = /^(E:\\agent\\codex\\tmp\\trutina-trial-[a-f0-9]{32})\\profile$/.exec(profile);
  if (!managed || !match) throw Error('试验资料路径无效');
  const scratch = path.win32.join(match[1], 'scratch');
  const data = path.win32.join(profile, 'trutina-data');
  if ((env.HARNESS_DATA_ROOT !== undefined && env.HARNESS_DATA_ROOT !== data) ||
      (env.TRUTINA_RUNTIME_SCRATCH !== undefined && env.TRUTINA_RUNTIME_SCRATCH !== path.win32.join(scratch, 'backend'))) {
    throw Error('试验资料与临时目录不匹配');
  }
  // The caller must already own a fresh profile. Reject a junction before traversing it.
  const folders = ['shell\\temp', 'shell\\cache', 'backend\\temp', 'backend\\cache'].map(name => path.win32.join(scratch, name));
  for (const dir of [profile, path.win32.join(data, 'runtime'), ...folders]) {
    let current = 'E:\\';
    for (const part of dir.slice(3).split('\\')) {
      current = path.win32.join(current, part);
      const info = fs.lstatSync(current, { throwIfNoEntry: false });
      if (!info && dir !== profile) break;
      if (!info?.isDirectory() || fs.realpathSync.native(current) !== current) throw Error('试验路径不存在或已重定向');
    }
  }
  return scratch;
}

/** Refuse junctions before creating a child. Verify every parent down from the volume root. */
function scratchDir(dir) {
  const parent = path.dirname(dir);
  if (dir === parent) return;
  scratchDir(parent);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir);
  if (!fs.lstatSync(dir).isDirectory() || path.relative(dir,fs.realpathSync.native(dir))) throw Error('临时目录已重定向');
}

/** Compare independent renderer bytes and re-attest the same generation on backend restarts. */
function verifyDesktopBuild(spec, readShellDigest, hashInRenderer) {
  let accepted;
  return async ({ backend, entry }) => {
    if (typeof entry !== 'string' || !entry.length || entry.length > 2 * 1024 * 1024) throw Error('工作台首页异常');
    const bytes = Buffer.from(entry, 'base64');
    if (bytes.toString('base64') !== entry) throw Error('工作台编码无效');
    const renderer = await hashInRenderer(bytes);
    if (renderer !== require('node:crypto').createHash('sha256').update(bytes).digest('hex')) throw Error('工作台核验失败');
    const hashes = { shell: readShellDigest(), renderer, backend };
    if (accepted) {
      if (Object.keys(hashes).some(key => hashes[key] !== accepted[key])) throw Error('运行组件已变化，请重新启动');
      return accepted;
    }
    await confirmLaunch(spec, hashes);
    accepted = Object.freeze({ buildId: spec.buildId, ...hashes });
    return accepted;
  };
}

/** Pin the exact file while comparing the bounded canonical bytes from this challenge. */
function verifyHandshakeFile(file, expected, text) {
  const bytes = Buffer.from(text);
  const matches = stat => stat.isFile() && stat.nlink === 1n && stat.dev === expected.dev &&
    stat.ino === expected.ino && stat.size === BigInt(bytes.length);
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(bytes.length + 1);
    if (!matches(fs.fstatSync(fd, { bigint: true })) ||
        fs.readSync(fd, buffer, 0, buffer.length, 0) !== bytes.length ||
        !buffer.subarray(0, bytes.length).equals(bytes) ||
        !matches(fs.lstatSync(file, { bigint: true }))) throw Error('构建确认或原始回执不匹配');
  } finally { fs.closeSync(fd); }
}

/** Publish one exclusive receipt and wait for the build selector to commit this exact launch. */
async function confirmLaunch({ root, nonce, buildId, receipt }, hashes, timeoutMs = 90000) {
  const valid = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
  if (!valid(buildId) || !/^(?:[0-9a-f]{32}|[0-9a-f]{64})$/.test(nonce) ||
      path.resolve(receipt) !== path.join(root, nonce + '.json') || fs.lstatSync(root).isSymbolicLink() ||
      path.relative(root, fs.realpathSync.native(root)) !== '' || fs.existsSync(receipt + '.ready')) throw Error('启动回执无效或已存在');
  const { shell, backend, renderer } = hashes;
  if (![shell, backend, renderer].every(valid)) throw Error('缺少构建摘要');
  const data = JSON.stringify({ buildId, nonce, shell, backend, renderer });
  fs.writeFileSync(receipt, data, { flag: 'wx', flush: true });
  if (fs.readFileSync(receipt, 'utf8') !== data) throw Error('启动回执写入不完整');
  const expected = JSON.stringify({ buildId, nonce });
  // Wall-clock jumps must neither extend the deadline nor revive an expired launch.
  const wallEnd = Date.now() + timeoutMs;
  const end = performance.now() + timeoutMs;
  const expired = () => performance.now() >= end || Date.now() >= wallEnd;
  const original = fs.lstatSync(receipt, { bigint: true });
  let pending;
  while (!expired()) {
    await new Promise(resolve => setTimeout(resolve, 50));
    if (expired()) break;
    const file = receipt + '.ready';
    const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stat && !pending) continue;
    if (!stat || !stat.isFile() || stat.nlink !== 1n || stat.size > 4096n ||
        (pending && (pending.dev !== stat.dev || pending.ino !== stat.ino))) throw Error('构建确认文件异常');
    // The pinned selector exclusively creates the name before a single write and flush.
    // Never attest on existence. Only an empty, unchanged file can still be awaiting that write.
    if (stat.size === 0n) {
      if (!pending) pending = stat;
      continue;
    }
    if (path.relative(root, fs.realpathSync.native(root))) throw Error('构建确认路径已变化');
    verifyHandshakeFile(file, stat, expected);
    verifyHandshakeFile(receipt, original, data);
    if (expired()) break;
    return;
  }
  throw Error('未收到启动确认，已阻止新任务');
}

/** Accept only plain-http loopback URLs so a compromised child cannot point the window elsewhere. */
function parseReadyLine(line) {
  const m = READY_RE.exec(line);
  if (!m) return null;
  let url;
  try { url = new URL(m[1]); } catch { return null; }
  if (url.protocol !== 'http:' || !LOOPBACK.has(url.hostname)) return null;
  return url.href;
}

/** The operator token travels in the URL fragment or query; never let it reach a log file. */
function redact(text) {
  return String(text)
    .replace(/HARNESS_READY \S+/g, 'HARNESS_READY <url>')
    .replace(/([#&?](?:key|token)=)[^&\s]+/gi, '$1***');
}

function backoffDelay(attempt) {
  return Math.min(30000, 1000 * 2 ** Math.max(0, attempt - 1));
}

class BackendManager extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.execPath   executable that runs as Node with ELECTRON_RUN_AS_NODE=1
   * @param {string} o.cliPath    backend entry (src/cli.ts)
   * @param {string} o.dataRoot
   * @param {string} [o.appRoot]  installed resources directory (process.resourcesPath when packaged); the agent may not write there
   * @param {string} [o.locationFile] the location.json the shell reads its data root from; the agent may not write it
   * @param {string[]} [o.args]   overrides the default argument list after the flags (for fixtures)
   */
  constructor({ execPath, cliPath, dataRoot, appRoot, locationFile, platform = process.platform, env = process.env, spawn = childProcess.spawn, readyTimeoutMs, maxStartFailures = 3, stableMs = 60000, stopTimeoutMs = 5000, logLimit = LOG_LIMIT }) {
    super();
    Object.assign(this, { execPath, cliPath, dataRoot, appRoot, locationFile, platform, baseEnv: env, spawnImpl: spawn, readyTimeoutMs, maxStartFailures, stableMs, stopTimeoutMs, logLimit });
    const runtimePath = platform === 'win32' ? path.win32 : path.posix;
    this.runtime = runtimePath.join(dataRoot, 'runtime');
    const scratch = managedScratch(platform, env, appRoot);
    if ([scratch, dataRoot].some(dir => /trutina-trial/i.test(dir)) &&
        (!scratch || !/trutina-trial/.test(scratch) || dataRoot !== path.win32.join(env.PORTABLE_EXECUTABLE_DIR, 'trutina-data'))) {
      throw Error('试验数据目录与资料路径不匹配');
    }
    this.scratch = scratch && runtimePath.join(scratch,'backend');
    // Full package verification runs between the probe and readiness. Leave time for backend initialization.
    if (readyTimeoutMs === undefined) this.readyTimeoutMs = scratch ? 150000 : 90000;
    this.runtimeTemp = runtimePath.join(this.scratch || this.runtime, 'temp');
    this.logFile = path.join(dataRoot, 'logs', 'backend.log');
    this.child = null;
    this.url = null;
    this.failures = 0;
    this.stopping = false;
    this.restartTimer = null;
    this.lastError = '';
  }

  /** Only a launch with the native trust handshake can select a sealed offline archive. */
  moduleSeal() {
    const seal = this.baseEnv.TRUTINA_MODULE_SEAL;
    return this.attest && this.scratch && /^[a-f0-9]{64}$/.test(seal || '') ? seal : undefined;
  }

  args() {
    const preload = this.moduleSeal() ? ['--import', require('node:url').pathToFileURL(path.join(path.dirname(this.cliPath), 'snapshot-modules.mjs')).href] : [];
    // Only the packaged Windows shell carries these hashes. Leave development and other packages unchanged.
    const pins = require('./package.json').vernierNative;
    const native = [];
    if (this.platform === 'win32' && pins !== undefined && !process.argv.includes('--vernier-typescript')) {
      const root = path.dirname(path.dirname(this.cliPath));
      for (const file of ['rust/target/vernier_node.node', 'rust/target/release/vernier-engine.exe', 'rust/boot.mjs']) {
        const bytes = fs.readFileSync(path.join(root, file));
        if (require('node:crypto').createHash('sha256').update(bytes).digest('hex') !== pins?.[file]) {
          throw new Error('Native build mismatch: ' + file);
        }
      }
      native.push('--conditions=vernier-rust-fast', '--import', require('node:url').pathToFileURL(path.join(root, 'rust/boot.mjs')).href);
    }
    return ['--disable-warning=ExperimentalWarning', ...native, ...preload, this.cliPath, '--runtime', this.runtime, 'workbench'];
  }

  env() {
    // A stable port keeps the window origin, and with it localStorage, the same across launches.
    const env = {
      ...this.baseEnv, ELECTRON_RUN_AS_NODE: '1', HARNESS_DATA_ROOT: this.dataRoot, HARNESS_DESKTOP: '1', HARNESS_PORT: '17321',
      TEMP: this.runtimeTemp, TMP: this.runtimeTemp, TMPDIR: this.runtimeTemp,
    };
    // Only the shell may sign a receipt. The child reports bytes through its private stdout pipe.
    for (const name of ['TRUTINA_BOOT_RECEIPT', 'TRUTINA_BOOT_NONCE', 'TRUTINA_SCAN_SEAL', 'TRUTINA_PROBE']) delete env[name];
    if (!this.moduleSeal()) delete env.TRUTINA_MODULE_SEAL;
    if (this.attest) env.TRUTINA_PROBE = '1';
    if (this.scratch) env.TRUTINA_RUNTIME_SCRATCH = this.scratch;
    else delete env.TRUTINA_RUNTIME_SCRATCH;
    if (this.appRoot) env.HARNESS_APP_ROOT = this.appRoot;
    else delete env.HARNESS_APP_ROOT;
    if (this.locationFile) env.HARNESS_LOCATION_FILE = this.locationFile;
    else delete env.HARNESS_LOCATION_FILE;
    // Installed off the system drive on Windows: the agent stays off it too.
    if (this.platform === 'win32' && !/^c:/i.test(this.dataRoot)) env.HARNESS_PROTECT_SYSTEM_DRIVE = '1';
    return env;
  }

  openLog() {
    fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
    try {
      if (fs.statSync(this.logFile).size > this.logLimit) fs.renameSync(this.logFile, this.logFile + '.1');
    } catch { /* no previous log */ }
    const stream = fs.createWriteStream(this.logFile, { flags: 'a' });
    // stop() waits for this so callers can delete or move the data root right after (Windows keeps open files locked).
    this.logClosed = new Promise((resolve) => { stream.once('close', resolve); stream.once('error', resolve); });
    // A backend that runs for days in the tray must not grow its log without bound; the next start rotates it.
    let budget = this.logLimit;
    try { budget -= fs.statSync(this.logFile).size; } catch { /* new file */ }
    const fit = (text) => {
      if (budget <= 0) return '';
      const s = String(text);
      budget -= Buffer.byteLength(s);
      return budget > 0 ? s : s + '\n[log limit reached; further output dropped until the next start]\n';
    };
    return {
      write: (text) => { const s = fit(text); if (s) stream.write(s); },
      end: (text) => stream.end(text === undefined ? undefined : fit(text)),
    };
  }

  start() {
    if (this.baseEnv.TRUTINA_SCAN_SEAL && !this.admitted) throw Error('清单尚未校验');
    if (this.child) return;
    clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.stopping = false;
    this.url = null;
    // Node can use the temp directory before the CLI prepares its runtime.
    if (this.scratch) scratchDir(this.runtimeTemp);
    else fs.mkdirSync(this.runtimeTemp, { recursive: true });
    const log = this.openLog();
    log.write(`\n=== ${new Date().toISOString()} start ${this.cliPath}\n`);
    let child;
    try {
      child = this.spawnImpl(this.execPath, this.args(), {
        cwd: path.dirname(path.dirname(this.cliPath)),
        env: this.env(),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      log.end(`spawn failed: ${error.message}\n`);
      this.onExit(null, null, false, `无法启动后端：${error.message}`);
      return;
    }
    this.child = child;
    const startedAt = Date.now();
    let ready = false;
    let admitted = !this.attest;
    let probing = false;
    let tail = '';
    const keepTail = (s) => { tail = (tail + s).slice(-4000); };
    const readyTimer = setTimeout(() => {
      if (ready || this.child !== child) return;
      this.lastError = '后端在规定时间内没有就绪';
      log.write(`ready timeout after ${this.readyTimeoutMs} ms\n`);
      this.kill(child);
    }, this.readyTimeoutMs);

    child.stdin.on('error', () => { /* child closed stdin first */ });
    child.stderr.on('data', (chunk) => { const s = redact(chunk.toString()); keepTail(s); log.write(s); });
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      if (!admitted) {
        if (!line.startsWith('TRUTINA_PROBE ') || probing) {
          this.lastError = '后端未按协议等待构建确认';
          this.kill(child);
          return;
        }
        probing = true;
        void Promise.resolve().then(() => this.attest(JSON.parse(line.slice('TRUTINA_PROBE '.length)))).then(() => {
          if (this.child !== child || this.stopping) return;
          admitted = true;
          child.stdin.write('TRUTINA_START\n');
        }).catch(error => {
          if (this.child !== child) return;
          this.lastError = '构建核验失败：' + error.message;
          log.write('build confirmation rejected before navigation\n');
          this.kill(child);
        });
        return;
      }
      const url = !ready && parseReadyLine(line);
      if (url) {
        ready = true;
        clearTimeout(readyTimer);
        this.url = url;
        log.write(`ready (pid ${child.pid})\n`);
        this.emit('ready', url);
        return;
      }
      log.write('[stdout] ' + redact(line) + '\n');
    });
    child.on('error', (error) => { keepTail(error.message); log.write(`process error: ${error.message}\n`); });
    child.on('exit', (code, signal) => {
      clearTimeout(readyTimer);
      log.end(`=== exit code=${code} signal=${signal}\n`);
      if (this.child !== child) return;
      this.child = null;
      if (ready && Date.now() - startedAt >= this.stableMs) this.failures = 0;
      const reason = this.lastError || tail.trim().split('\n').slice(-5).join('\n') || `后端退出（code=${code}, signal=${signal}）`;
      this.lastError = '';
      this.onExit(code, signal, ready, reason);
    });
  }

  onExit(code, signal, wasReady, reason) {
    this.url = null;
    if (this.stopping) { this.emit('stopped', { code, signal }); return; }
    this.failures += 1;
    this.emit('exit', { code, signal, wasReady, reason, failures: this.failures });
    if (!wasReady && this.failures >= this.maxStartFailures) {
      this.emit('failed', { reason, logFile: this.logFile });
      return;
    }
    const delay = backoffDelay(this.failures);
    this.restartTimer = setTimeout(() => this.start(), delay);
    this.emit('restarting', { delay, failures: this.failures });
  }

  /** Manual retry after a failure: forget earlier failures and start now. */
  retry() {
    this.failures = 0;
    if (!this.child) this.start();
  }

  kill(child) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    if (process.platform === 'win32' && child.pid) {
      // Tree kill: the backend may have spawned shells or model tool processes.
      try { childProcess.spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { /* fall through */ }
    }
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }

  /** Close stdin (the protocol's shutdown signal), then force-kill after the timeout. Resolves when the child is gone. */
  stop() {
    this.stopping = true;
    clearTimeout(this.restartTimer);
    this.restartTimer = null;
    const child = this.child;
    const logClosed = () => this.logClosed || Promise.resolve();
    if (!child) return logClosed().then(() => ({ forced: false }));
    return new Promise((resolve) => {
      let forced = false;
      const timer = setTimeout(() => { forced = true; this.kill(child); }, this.stopTimeoutMs);
      child.once('exit', () => { clearTimeout(timer); void logClosed().then(() => resolve({ forced })); });
      try { child.stdin.end(); } catch { this.kill(child); }
    });
  }

  readLogTail(lines = 40) {
    try {
      const text = fs.readFileSync(this.logFile, 'utf8');
      return redact(text.split(/\r?\n/).slice(-lines).join('\n'));
    } catch { return ''; }
  }
}

/** A pre-created file cannot unlock the backend. Only the native verifier knows the one-use preimage. */
async function awaitInventory(pin, read, timeout = 25000) {
  if (!/^[a-f0-9]{64}$/.test(pin)) throw Error('清单校验凭证无效');
  const until = performance.now() + timeout;
  while (performance.now() < until) {
    const value = read();
    if (value !== undefined && value.length !== 0) {
      if (!/^[a-f0-9]{64}$/.test(value) || require('node:crypto').createHash('sha256').update(value).digest('hex') !== pin)
        throw Error('清单校验凭证无效');
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 12));
  }
  throw Error('等待清单校验超时');
}

/** Time a single transient native edit on an offline, attested workbench. Never synthesize Enter or submit. */
async function probeEditor(wc, origin, build, timeout = 9000) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) || !/^[a-f0-9]{64}$/.test(build)) throw Error('timing identity');
  const badge = build.slice(0, 8);
  const marker = 'trutina' + require('node:crypto').randomBytes(12).toString('hex');
  const until = performance.now() + timeout;
  /** Return only a state code. A different draft or renderer is never eligible for cleanup. */
  function inspect(phase, token, shortId, host) {
    const H = window.H, doc = document;
    const el = doc.getElementById('input'), button = doc.getElementById('btn-send');
    const stamp = doc.getElementById('build-fingerprint');
    if (location.origin !== host || !el || !button || stamp?.dataset.verified !== 'true' ||
        stamp.textContent !== shortId || !H?.composer) return 'wait';
    if (phase === 'reset') {
      if (el.value === token) H.composer.setText('');
      return el.value ? 'changed' : 'reset';
    }
    if (phase === 'cleared') return !el.value && button.disabled && H.composer.isEmpty() ? 'done' : 'wait';
    if (phase === 'typed') {
      if (el.value !== token) return el.value ? 'changed' : 'wait';
      return button.checkVisibility() && !button.disabled ? 'send' : 'input';
    }
    if (!H.state.settings || H.state.connected !== true || el.disabled || el.readOnly ||
        !el.checkVisibility() || !button.checkVisibility()) return 'wait';
    if (el.value || !H.composer.isEmpty() || !button.disabled) return 'changed';
    el.focus();
    return doc.activeElement === el ? 'blank' : 'wait';
  }
  /** The renderer receives only fixed code, a random marker and two validated public identifiers. */
  async function state(phase) {
    if (wc.getURL() !== origin + '/') throw Error('timing navigation');
    const r = await wc.executeJavaScript('(' + inspect.toString() + ')(...' + JSON.stringify([phase, marker, badge, origin]) + ')');
    if (r === 'changed') throw Error('timing occupied');
    return r;
  }
  const pause = () => new Promise(resolve => setTimeout(resolve, 12));
  while (await state('prepare') !== 'blank') {
    if (performance.now() > until) throw Error('timing unavailable');
    await pause();
  }
  let input, send;
  try {
    await wc.insertText(marker);
    do {
      const value = await state('typed');
      if (value === 'send' || value === 'input') input ??= Date.now();
      if (value === 'send') { send = Date.now(); break; }
      await pause();
    } while (performance.now() < until);
  } finally { await state('reset'); }
  if (!input || !send || await state('cleared') !== 'done') throw Error('timing incomplete');
  return { badge, input, send, cleared: Date.now() };
}

module.exports = { probeEditor, awaitInventory, BackendManager, parseReadyLine, redact, backoffDelay, confirmLaunch, verifyDesktopBuild, managedScratch, scratchDir };
