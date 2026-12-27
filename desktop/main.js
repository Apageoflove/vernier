'use strict';
const { app, BrowserWindow, WebContentsView, Tray, Menu, Notification, dialog, shell, ipcMain, nativeImage, nativeTheme, session } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { setTimeout: delay } = require('node:timers/promises');
const { resolveDataRoot, writeLocation, isWritable, isProtectedDir, electronPaths, writeDataPointer } = require('./data-root');
const { probeEditor, awaitInventory, BackendManager, verifyDesktopBuild, managedScratch, scratchDir } = require('./backend');
const { closeAction } = require('./window-policy');
const { buildContextMenuTemplate } = require('./context-menu');
const { folderToOpen } = require('./open-folder');
const { trayImage } = require('./tray-icon');
const cachePolicy = require('./cache-policy');
const { freeBytes, spaceWarning } = require('./disk-space');
const { desktopUpdateOffer, selectDesktopUpdate, selectedDesktopRelease, localVersion, inheritedLocalReleaseLocation, launchLocalVersion, takeDesktopHandoffToken, requestDesktopLock, startDesktopHandoffHeartbeat } = require('./local-version');

const APP_ID = 'com.vernier.desktop';
const PAGES_DIR = path.join(__dirname, 'pages');
const ICON = path.join(__dirname, 'assets', 'icon.png');
// Windows Explorer cannot resolve paths inside app.asar. Use the real ICO for taskbar grouping.
function applyWindowIdentity(window) {
  if (process.platform !== 'win32') return;
  const iconFile = app.isPackaged ? path.join(process.resourcesPath, 'vernier.ico') : path.join(__dirname, 'assets', 'icon.ico');
  window.setIcon(nativeImage.createFromPath(ICON));
  const details = { appId: APP_ID };
  if (fs.existsSync(iconFile)) Object.assign(details, { appIconPath: iconFile, appIconIndex: 0 });
  window.setAppDetails(details);
}

const wantsQuit = process.argv.includes('--quit');
const wantsLocalRelease = process.argv.includes('--launch-local-version');
const prefersLocalRelease = process.argv.includes('--prefer-local-version');

let shellLogWrites = 0;
function shellLog(message) {
  if (!dataRoot) return;
  try {
    const file = path.join(dataRoot, 'logs', 'desktop.log');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (shellLogWrites++ % 200 === 0) cachePolicy.rotateIfLarge(file);
    fs.appendFileSync(file, `${new Date().toISOString()} [${process.pid}] ${message}\n`);
  } catch { /* logging must never break startup */ }
}

app.setName('VERNIER');
if (process.platform === 'win32') app.setAppUserModelId(APP_ID);

/* ---------- data root: must be settled before `ready` ---------- */
const devDefault = app.isPackaged ? undefined : (process.env.HARNESS_DESKTOP_DEV_DATA || path.join(__dirname, '.dev-data'));
function startupLocation() {
  try {
    const inherited = inheritedLocalReleaseLocation();
    if (inherited) {
      const unusable = (dir) => isProtectedDir(dir, { homedir: os.homedir() }) || !isWritable(dir);
      if (unusable(inherited.dataRoot) || unusable(inherited.base)) throw new Error('Local release data location is not writable or permitted');
      return inherited;
    }
    return resolveDataRoot({ platform: process.platform, env: process.env, execPath: app.getPath('exe'), homedir: os.homedir(), defaultDir: devDefault });
  } catch (error) {
    return { dataRoot: null, error: error.message };
  }
}
const location = startupLocation();
// The backend compares paths by their real long form, so expand 8.3 names (e.g. DESKTO~3) the installer may launch us with.
// Capture the fallback before any backend or tool child can inherit it.
const voiceEnvironment = process.env.DASHSCOPE_API_KEY;
delete process.env.DASHSCOPE_API_KEY;
const dataRoot = location.dataRoot ? realDir(location.dataRoot) : null;
const scratch = app.isPackaged && managedScratch(process.platform,process.env,process.resourcesPath);
function realDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); return fs.realpathSync.native(dir); } catch { return dir; }
}
if (dataRoot) {
  const p = electronPaths(dataRoot);
  if (scratch) {
    // Preserve localStorage and existing user data. Rebuildable caches and temp files live on E.
    p.temp = path.join(scratch,'shell','temp');
    const cache = path.join(scratch,'shell','cache');
    scratchDir(p.temp);
    scratchDir(cache);
    app.commandLine.appendSwitch('disk-cache-dir',cache);
  }
  for (const dir of Object.values(p)) fs.mkdirSync(dir, { recursive: true });
  app.setPath('userData', p.userData);
  app.setPath('sessionData', p.sessionData);
  app.setPath('crashDumps', p.crashDumps);
  app.setPath('temp', p.temp);
  app.setAppLogsPath(p.logs);
  for (const [name, value] of cachePolicy.chromiumSwitches()) app.commandLine.appendSwitch(name, value);
}

/* ---------- single instance ---------- */
const handoffToken = takeDesktopHandoffToken();
// A local-release candidate renews its startup reservation until it takes the lock; the selector can then fail over within seconds of a crash.
const stopHandoffHeartbeat = startDesktopHandoffHeartbeat(dataRoot, handoffToken);
const selecting = wantsLocalRelease && !wantsQuit;
void startDesktop();

async function startDesktop() {
  try {
    const token = location.source === 'local-release' && !wantsQuit && !selecting ? handoffToken : undefined;
    const acquire = () => requestDesktopLock(dataRoot, token, () => app.requestSingleInstanceLock({ quit: wantsQuit }));
    let gotLock = acquire();
    while (gotLock === null) {
      await delay(100);
      gotLock = acquire();
    }
    stopHandoffHeartbeat();
    if (!selecting) {
      if (!gotLock || wantsQuit) app.quit();
      else {
        if (prefersLocalRelease && location.source !== 'local-release' && dataRoot) {
          let released = false;
          try {
            if (selectedDesktopRelease(dataRoot)) {
              await launchLocalVersion(dataRoot, realDir(location.base), () => { app.releaseSingleInstanceLock(); released = true; });
              app.quit();
              return;
            }
          } catch (error) {
            shellLog(`selected local release unavailable: ${error.message}`);
            if (released && !acquire()) { app.quit(); return; }
          }
        }
        prepareProfile();
        run();
      }
      return;
    }
    if (!gotLock) throw new Error('Close the running desktop before launching a local release');
    if (!dataRoot) throw new Error(location.error);
    if (location.source === 'local-release') throw new Error('Use the original desktop launcher to select a local release');
    const base = realDir(location.base);
    const release = await launchLocalVersion(dataRoot, base, () => app.releaseSingleInstanceLock());
    shellLog(`local release spawned id=${release.releaseId} sha256=${release.artifactSha256} pid=${release.pid}`);
    if (release.acknowledgedPid) {
      shellLog(`local release acknowledged id=${release.releaseId} pid=${release.acknowledgedPid}`);
    }
    app.quit();
  } catch (error) {
    shellLog(`desktop startup failed: ${error.message}`);
    dialog.showErrorBox(selecting ? '本地版本启动失败' : '桌面启动失败', error.message);
    app.exit(1);
  }
}

function prepareProfile() {
  if (dataRoot) {
    const p = electronPaths(dataRoot);
    // Maintain caches only after taking the profile lock, including when reusing a legacy profile.
    if (!scratch && location.source !== 'local-release') cachePolicy.emptyDir(p.temp);
    cachePolicy.keepNewestFiles(p.crashDumps);
    if (!scratch && location.source !== 'local-release' && !prefersLocalRelease) cachePolicy.trimRebuildableCaches([p.userData, p.sessionData]);
  }
  if (location.reason) shellLog(`data root source=${location.source} dataRoot=${dataRoot} reason=${location.reason}`);
}

function run() {
  let win = null;
  let tray = null;
  let quitting = false;
  let cleanedUp = false;
  let backendOrigin = null;
  let failure = null;
  let hiddenHintShown = false;
  const shellStartedAt = Date.now();
  const profiling = process.env.HARNESS_TRUTINA_OFFLINE === '1' && process.env.TRUTINA_INPUT_TIMING === '1';
  const stages = {};
  const stage = name => { if (profiling && stages[name] === undefined) stages[name] = Date.now() - shellStartedAt; };
  const STARTUP_STEPS = ['准备数据目录', '启动后端服务', '加载界面'];
  let startupStatus = { step: 1, total: STARTUP_STEPS.length, text: '正在准备数据目录…', stageStartedAt: shellStartedAt };
  const setStartupStep = (step, text) => { startupStatus = { step, total: STARTUP_STEPS.length, text, stageStartedAt: Date.now() }; };
  let lastSpaceLevel = 'ok';
  const notifications = new Set();

  const launchId = process.env.TRUTINA_BUILD_ID;
  const managed = Boolean(launchId || process.env.TRUTINA_BOOT_RECEIPT || process.env.TRUTINA_BOOT_NONCE);
  const backendCli = (!managed && process.env.HARNESS_DESKTOP_BACKEND)
    || (app.isPackaged
      ? path.join(realDir(process.resourcesPath), 'backend', 'harness', 'src', 'cli.ts')
      : path.resolve(__dirname, '..', 'src', 'cli.ts'));

  const appRoot = app.isPackaged ? realDir(process.resourcesPath) : undefined;
  const { randomBytes, createHmac } = require('node:crypto');
  const researchApprovalSecret = randomBytes(32).toString('hex');
  const desktopUpdateKey = randomBytes(32).toString('hex');
  let updating = false;
  const backend = dataRoot ? new BackendManager({ execPath: process.execPath, cliPath: backendCli, dataRoot, appRoot, env: { ...process.env, HARNESS_RESEARCH_APPROVAL_SECRET: researchApprovalSecret, HARNESS_DESKTOP_UPDATE_KEY: desktopUpdateKey }, locationFile: location.base ? path.join(realDir(location.base), 'location.json') : undefined }) : null;
  let buildInfo = null;
  let releaseInventory;
  if (backend && managed) {
    if (!app.isPackaged || process.platform !== 'win32') throw Error('缺少受信任的本地构建');
    const spec = {
      root: path.resolve('F:/harness/trutina-launcher/receipts'),
      receipt: process.env.TRUTINA_BOOT_RECEIPT, nonce: process.env.TRUTINA_BOOT_NONCE, buildId: launchId,
    };
    // Keep the loading window responsive while the host checks the rest of the installed files.
    const pin = process.env.TRUTINA_SCAN_SEAL;
    if (pin) {
      const marker = path.join(spec.root, spec.nonce + '.json.checked');
      releaseInventory = () => awaitInventory(pin, () => {
        const stat = fs.lstatSync(marker, { throwIfNoEntry: false });
        if (!stat) return undefined;
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 64 || path.relative(marker, fs.realpathSync.native(marker)))
          throw Error('清单校验凭证无效');
        return fs.readFileSync(marker, 'utf8');
      });
    }
    delete process.env.TRUTINA_BOOT_RECEIPT;
    delete process.env.TRUTINA_BOOT_NONCE;
    // Electron treats app.asar as a directory. Hash the actual archive, not its virtual file tree.
    const readShell = () => require('node:crypto').createHash('sha256')
      .update(require('original-fs').readFileSync(path.join(appRoot, 'app.asar'))).digest('hex');
    const verify = verifyDesktopBuild(spec, readShell, hashEntry);
    backend.attest = async report => {
      buildInfo = await verify(report);
      shellLog('verified build ' + buildInfo.buildId);
    };
  }

  /** Challenge only the loading document in the primary window, with an attempt-local request ID. */
  function hashEntry(bytes) {
    return new Promise((resolve, reject) => {
      const wc = win.webContents;
      const challenge = randomBytes(16).toString('hex');
      const active = () => !wc.isDestroyed() && wc.getURL() === pageUrl('loading.html');
      const reply = (event, id, digest) => {
        if (challenge !== id || event.sender !== wc || event.senderFrame !== wc.mainFrame || !active()) return;
        clear(); resolve(digest);
      };
      const send = () => {
        if (active()) wc.send('shell:entry', challenge, bytes);
        else { clear(); reject(Error('启动页面已更换')); }
      };
      const timer = setTimeout(() => { clear(); reject(Error('工作台响应超时')); }, 10000);
      const clear = () => {
        clearTimeout(timer);
        ipcMain.removeListener('shell:entry-digest', reply);
        wc.removeListener('did-finish-load', send);
      };
      ipcMain.on('shell:entry-digest', reply);
      if (wc.isLoadingMainFrame()) wc.once('did-finish-load', send);
      else send();
    });
  }
  // harness.cmd / workbench.cmd follow this pointer so the dev entry points share the installed app's data.
  if (dataRoot && app.isPackaged) {
    try { writeDataPointer({ platform: process.platform, env: process.env, homedir: os.homedir(), base: location.base && realDir(location.base), dataRoot, runtime: backend.runtime }); }
    catch (error) { shellLog(`data pointer not written: ${error.message}`); }
  }

  app.on('second-instance', (_event, argv, _workingDirectory, additionalData) => {
    if (!updating && ((additionalData && additionalData.quit) || argv.includes('--quit'))) quitApp();
    else showWindow();
  });

  function showWindow() {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }

  function quitApp() {
    quitting = true;
    app.quit();
  }

  function pageUrl(name) { return pathToFileURL(path.join(PAGES_DIR, name)).href; }
  function isShellPage(url) { return typeof url === 'string' && url.startsWith(pathToFileURL(PAGES_DIR).href + '/'); }
  function isBackendUrl(url) {
    try { return backendOrigin !== null && new URL(url).origin === backendOrigin; } catch { return false; }
  }
  function openExternal(url) {
    try {
      const u = new URL(url);
      if (u.protocol === 'http:' || u.protocol === 'https:') void shell.openExternal(u.href);
    } catch { /* ignore malformed */ }
  }

  function createWindow() {
    // Read the existing preference before Windows allocates the first compositor surface.
    let theme = 'system';
    try {
      const saved = JSON.parse(fs.readFileSync(path.join(backend.runtime, 'chat', 'settings.json'), 'utf8')).theme;
      if (saved === 'dark' || saved === 'light') theme = saved;
    } catch { /* A fresh or unavailable runtime follows the system. */ }
    const dark = theme === 'system' ? nativeTheme.shouldUseDarkColors : theme === 'dark';
    win = new BrowserWindow({
      width: 1280, height: 820, minWidth: 880, minHeight: 560,
      show: false, title: 'VERNIER', icon: process.platform === 'win32' ? path.join(__dirname, 'assets', 'icon.ico') : ICON, autoHideMenuBar: true, backgroundColor: dark ? '#09090B' : '#E6E9EE',
      webPreferences: {
        additionalArguments: ['--vernier-color=' + (dark ? 'dark' : 'light')],
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true,
        webviewTag: false, spellcheck: false,
      },
    });
    applyWindowIdentity(win);
    win.on('page-title-updated', event => event.preventDefault());
    win.setMenuBarVisibility(false);
    win.once('ready-to-show', () => {
      stage('paint');
      // The signed launcher verifies ownership of a visible window before
      // admitting the backend. Timing probes must not take keyboard focus.
      if (process.argv.includes('--start-in-tray')) return;
      if (profiling) win.showInactive();
      else win.show();
    });
    win.on('close', (event) => {
      if (quitting) return;
      event.preventDefault();
      if (closeAction() === 'minimize') { win.minimize(); return; }
      win.hide();
      if (!hiddenHintShown && tray && process.platform === 'win32') {
        hiddenHintShown = true;
        tray.displayBalloon({ iconType: 'info', title: 'VERNIER 仍在运行', content: '窗口已隐藏到托盘，后台任务继续执行。右键托盘图标可退出。' });
      }
    });
    const wc = win.webContents;
    const guard = (event, url) => {
      if (isBackendUrl(url) || isShellPage(url)) return;
      event.preventDefault();
      openExternal(url);
    };
    wc.on('did-start-navigation', (_e,_url,inPlace,main) => { if (main && !inPlace) cancelVoice(); });
    wc.on('did-start-navigation',(_e,_url,inPlace,main)=>{if(main&&!inPlace)closeSite();});
    wc.on('render-process-gone',closeSite);
    wc.on('destroyed',closeSite);
    wc.on('render-process-gone', cancelVoice);
    wc.on('destroyed', cancelVoice);
    wc.on('will-navigate', guard);
    wc.on('will-redirect', guard);
    wc.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: 'deny' }; });
    // role 'paste' runs webContents.paste(), which fires the page's paste event exactly like Ctrl+V, so pasted images take the same path.
    wc.on('context-menu', (_event, params) => {
      const url = wc.getURL();
      if (!isBackendUrl(url) && !isShellPage(url)) return;
      const template = buildContextMenuTemplate(params);
      if (template.length) Menu.buildFromTemplate(template).popup({ window: win });
    });
    void win.loadURL(pageUrl('loading.html'));
  }

  function showFailure(reason) {
    failure = { reason: String(reason || '未知错误'), log: backend ? backend.readLogTail(40) : '', logFile: backend ? backend.logFile : '', dataRoot: dataRoot || '' };
    backendOrigin = null;
    if (win) void win.loadURL(pageUrl('error.html'));
  }

  function createTray() {
    tray = new Tray(trayImage(nativeImage, nativeTheme, process.platform, ICON));
    nativeTheme.on('updated', () => { if (tray && !tray.isDestroyed()) tray.setImage(trayImage(nativeImage, nativeTheme, process.platform, ICON)); });
    tray.setToolTip('VERNIER');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '打开 VERNIER', click: showWindow },
      { label: '新对话', click: () => { showWindow(); if (backendOrigin && win) win.webContents.send('desktop:new-conversation'); } },
      { type: 'separator' },
      { label: '更改数据目录…', click: changeDataRoot },
      { label: '打开数据目录', click: () => { if (dataRoot) void shell.openPath(dataRoot); } },
      { type: 'separator' },
      { label: '退出', click: quitApp },
    ]));
    tray.on('click', showWindow);
  }

  async function changeDataRoot() {
    if (!location.base) return;
    const result = await dialog.showOpenDialog(win && win.isVisible() ? win : undefined, {
      title: '选择 VERNIER 数据目录', defaultPath: dataRoot || undefined, properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths[0]) return;
    const chosen = path.resolve(result.filePaths[0]);
    if (dataRoot && path.relative(dataRoot, chosen) === '') return;
    if (isProtectedDir(chosen, { homedir: os.homedir() })) { dialog.showErrorBox('无法使用该目录', `目录位于系统受保护目录内：${chosen}`); return; }
    if (!isWritable(chosen)) { dialog.showErrorBox('无法使用该目录', `目录不可写：${chosen}`); return; }
    try { writeLocation(location.base, chosen); } catch (error) { dialog.showErrorBox('保存失败', error.message); return; }
    const localRelease = location.source === 'local-release';
    const { response } = await dialog.showMessageBox(win && win.isVisible() ? win : undefined, {
      type: 'info', buttons: [localRelease ? '退出应用' : '立即重启', '稍后'], defaultId: 0, cancelId: 1, title: '数据目录已更改',
      message: `新的数据目录：${chosen}`,
      detail: `重启后生效。旧目录 ${dataRoot} 中的数据不会自动搬迁，如需保留请在退出后手动复制。`,
    });
    if (response === 0) {
      if (!localRelease) app.relaunch();
      quitApp();
    }
  }

  /** The per-user fallback lives on C:. Caches there stay bounded, but conversations and memory grow, so offer a move once. */
  async function offerSystemDriveMove() {
    if (process.platform !== 'win32' || location.source !== 'fallback' || !location.base || !cachePolicy.onSystemDrive(dataRoot)) return;
    const marker = path.join(realDir(location.base), 'system-drive-notice.json');
    if (fs.existsSync(marker)) return;
    try { fs.writeFileSync(marker, JSON.stringify({ shownAt: new Date().toISOString() }) + '\n'); } catch { /* still ask this once */ }
    const { response } = await dialog.showMessageBox(win && win.isVisible() ? win : undefined, {
      type: 'question', buttons: ['选择其他目录', '继续使用'], defaultId: 0, cancelId: 1, title: '数据目录位于系统盘',
      message: `安装目录不可写，数据暂存在 ${dataRoot}`,
      detail: '缓存有固定上限，不会每次累加；但会话、记忆会随使用增长。建议改到非系统盘。可随时从托盘菜单「更改数据目录…」修改。',
    });
    if (response === 0) await changeDataRoot();
  }

  /** Warn once per level change; a full disk otherwise surfaces only as failed writes. */
  function checkDiskSpace() {
    if (!dataRoot) return;
    const warning = spaceWarning(dataRoot, freeBytes(dataRoot));
    const level = warning ? warning.level : 'ok';
    if (level === lastSpaceLevel) return;
    lastSpaceLevel = level;
    if (!warning) return;
    shellLog(`disk space ${level}: ${warning.body}`);
    if (Notification.isSupported()) new Notification({ title: warning.title, body: warning.body, icon: ICON }).show();
    else if (tray && process.platform === 'win32') tray.displayBalloon({ iconType: 'warning', title: warning.title, content: warning.body });
  }

  /* ---------- IPC ---------- */
  const fromBackendPage = (event) => isBackendUrl(event.senderFrame && event.senderFrame.url);
  const fromShellPage = (event) => isShellPage(event.senderFrame && event.senderFrame.url);
  const clip = (value, max) => (typeof value === 'string' ? value : '').slice(0, max);

  // Lazy storage and network initialization keep microphone permissions out of the boot path.
  const voiceTrusted = event => !!win && !win.isDestroyed() && event.sender === win.webContents &&
    event.senderFrame === event.sender.mainFrame && fromBackendPage(event);
  const voiceModules = app.isPackaged ? path.join(appRoot,'backend','harness','src','desktop') : path.join(__dirname,'..','src','desktop');
  let voiceStore, voiceTask, audioGrantUntil = 0;
  function cancelVoice() {
    audioGrantUntil = 0;
    voiceTask?.cancel();
    voiceTask = null;
  }
  ipcMain.handle('voice:command', (event, action, arg = {}) => {
    if (!voiceTrusted(event)) return {error:'仅本机桌面可使用语音'};
    try {
      const db = voiceStore ??= require(path.join(voiceModules,'voice-store.cjs')).store(dataRoot, require('electron').safeStorage, voiceEnvironment);
      if (action === 'view') return db.snapshot();
      if (action === 'stop' || action === 'cancel') {
        if (arg.id === voiceTask?.id) action === 'cancel' ? cancelVoice() : voiceTask?.finish();
        return {};
      }
      if (voiceTask?.active) return {error:'请先结束当前语音输入'};
      if (action === 'save') return db.save(arg.settings, arg.mode, arg.key);
      if (action === 'clear') return db.clear();
      if (action === 'export') {
        const file = path.join(dataRoot, 'voice-' + Date.now() + '.csv');
        fs.writeFileSync(file, db.csv(), {flag:'wx'});
        return {file};
      }
      if (action === 'begin' || action === 'probe') {
        const sender = event.sender;
        voiceTask = require(path.join(voiceModules,'voice-stream.cjs')).start(db, packet => {
          if (packet.type === 'ready') audioGrantUntil = Date.now() + 15000;
          if (['done','error','finishing'].includes(packet.type)) audioGrantUntil = 0;
          if (!sender.isDestroyed() && isBackendUrl(sender.getURL())) sender.send('voice:event',packet);
        }, {probe: action === 'probe'});
        return {id:voiceTask.id};
      }
      return {error:'未知语音操作'};
    } catch (error) {
      // Do not reflect socket messages, request arguments, credentials or filesystem paths.
      return {error:/^[一-鿿]/.test(error.message) && !/sk-/i.test(error.message) ? error.message : '语音服务不可用，请检查系统加密和本地数据目录'};
    }
  });
  ipcMain.on('voice:pcm', (event, id, frame) => {
    if (voiceTrusted(event) && id === voiceTask?.id) voiceTask?.pcm(frame);
  });
  app.on('before-quit', cancelVoice);
  ipcMain.handle('desktop:build-info', event =>
    win && event.sender === win.webContents && event.senderFrame === event.sender.mainFrame &&
      fromBackendPage(event) ? buildInfo : null);
  ipcMain.on('desktop:session-key', (event) => {
    let key = '';
    if (win && !win.isDestroyed() && event.sender === win.webContents &&
        event.senderFrame === event.sender.mainFrame && fromBackendPage(event) && isBackendUrl(backend?.url)) {
      key = new URLSearchParams(new URL(backend.url).hash.slice(1)).get('key') || '';
    }
    event.returnValue = key;
  });

  ipcMain.on('desktop:notify', (event, payload) => {
    if (!fromBackendPage(event) || !payload || typeof payload !== 'object') return;
    if (win && win.isVisible() && win.isFocused()) return;
    if (!Notification.isSupported()) { shellLog('notification skipped: no notification service'); return; }
    const conversationId = clip(payload.conversationId, 200);
    const n = new Notification({ title: clip(payload.title, 120) || 'VERNIER', body: clip(payload.body, 400), icon: ICON, silent: false });
    notifications.add(n);
    const drop = () => notifications.delete(n);
    n.on('click', () => {
      drop();
      showWindow();
      if (conversationId && backendOrigin && win) win.webContents.send('desktop:open-conversation', conversationId);
    });
    n.on('close', drop);
    n.on('failed', (_e, error) => { drop(); shellLog(`notification failed: ${error}`); });
    n.show();
    shellLog(`notification shown conversation=${conversationId || '-'}`);
  });
  ipcMain.handle('desktop:apply-update', async (event) => {
    if (process.platform !== 'win32' || !dataRoot || !backend || !backendOrigin || quitting || updating ||
        !win || event.sender !== win.webContents || event.senderFrame !== event.sender.mainFrame || !fromBackendPage(event)) return;
    updating = true;
    const origin = backendOrigin;
    const reserve = method => fetch(origin + '/api/desktop-update', {
      method, headers: { 'x-trutina-update': desktopUpdateKey }, signal: AbortSignal.timeout(5000),
    });
    let selected, reserved = false, stopped = false, released = false;
    try {
      const offer = desktopUpdateOffer(dataRoot);
      if (!offer) {
        await dialog.showMessageBox(win, { type: 'info', title: '本地更新', message: '当前没有待安装的本地版本' });
        return;
      }
      const { response } = await dialog.showMessageBox(win, {
        type: 'question', title: '本地更新', message: `安装 ${offer.releaseId} 并重新打开 VERNIER？`,
        detail: '继续使用当前的会话、设置和数据目录。请先保存尚未发送的内容。',
        buttons: ['稍后', '安装并重新打开'], defaultId: 0, cancelId: 0, noLink: true,
      });
      if (response !== 1 || quitting || backendOrigin !== origin) return;
      const ready = await reserve('POST');
      if (!ready.ok) throw Error(ready.status === 409 ? '有任务或请求尚未结束，请完成后再更新' : '后端无法准备更新');
      reserved = true;
      selected = selectDesktopUpdate(dataRoot, offer);
      const drain = await backend.stop();
      stopped = true;
      if (drain.forced) throw Error('旧后端没有正常退出，请重试');
      const release = await launchLocalVersion(dataRoot, realDir(location.base), () => { app.releaseSingleInstanceLock(); released = true; });
      shellLog(`desktop update acknowledged id=${release.releaseId} pid=${release.acknowledgedPid}`);
      cleanedUp = true;
      quitApp();
    } catch (error) {
      if (selected) {
        try { localVersion(dataRoot, 'recover', { expectedRevision: selected.revision }); }
        catch (recovery) { shellLog(`update selector recovery failed: ${recovery.message}`); }
      }
      if (released && !requestDesktopLock(dataRoot, undefined, () => app.requestSingleInstanceLock())) {
        cleanedUp = true;
        quitApp();
        return;
      }
      if (stopped) backend.start();
      else if (reserved) await reserve('DELETE').catch(() => undefined);
      throw Error(`更新失败：${error.message}`);
    } finally { updating = false; }
  });
  ipcMain.handle('desktop:confirm-research', async (event, input) => {
    if (event.sender !== win?.webContents || event.senderFrame !== event.sender.mainFrame || !fromBackendPage(event)) return null;
    const { sessionId, runId, action, digest } = input ?? {};
    if (typeof sessionId !== 'string' || typeof runId !== 'string' || typeof digest !== 'string') return null;
    if (!/^[\w-]{1,128}$/.test(sessionId) || !/^[\w-]{1,128}$/.test(runId) || !['approve', 'reject', 'revise', 'cancel'].includes(action)) return null;
    if (action === 'cancel' ? digest !== '' : !/^[a-f0-9]{64}$/.test(digest)) return null;
    const label = { approve: '批准此版本方案', reject: '拒绝方案', revise: '要求修改方案', cancel: '取消调研执行' }[action];
    const { response } = await dialog.showMessageBox(win, {
      type: 'question', title: '调研方案确认', message: label, detail: digest ? 'plan.md · ' + digest : '运行 ' + runId,
      buttons: ['返回', label], defaultId: 0, cancelId: 0, noLink: true,
    });
    if (response !== 1) return null;
    const stamp = Date.now();
    const mac = createHmac('sha256', researchApprovalSecret).update(JSON.stringify([sessionId, runId, action, digest, stamp])).digest('hex');
    return stamp + '.' + mac;
  });
  // A site gets its own temporary browser session, no preload and no access to
  // the workbench API. Keep the native view below a permanent host-owned address bar.
  let guest=null;
  function closeSite(){
    const old=guest;
    guest=null;
    if(!old)return;
    if(!old.owner.isDestroyed())old.owner.contentView.removeChildView(old.view);
    if(!old.view.webContents.isDestroyed())old.view.webContents.close({waitForBeforeUnload:false});
  }
  function siteBounds(rect){
    const [width,height]=win.getContentSize(),scale=win.webContents.getZoomFactor();
    if(!rect||!['x','y','width','height'].every(k=>Number.isFinite(rect[k])))return null;
    const x=Math.max(0,Math.ceil(rect.x*scale)),y=Math.max(70,Math.ceil(rect.y*scale));
    const w=Math.min(width-x,Math.floor(rect.width*scale)),h=Math.min(height-y,Math.floor(rect.height*scale));
    return w>=100&&h>=64?{x,y,width:w,height:h}:null;
  }
  function siteURL(raw){
    if(typeof raw!=='string'||raw.length>8192)return null;
    try{
      const url=new URL(raw),local=['localhost','127.0.0.1','[::1]'].includes(url.hostname);
      if(url.username||url.password||isBackendUrl(url.href)||url.port===new URL(backendOrigin).port&&local)return null;
      if(url.protocol!=='https:'&&!(local&&url.protocol==='http:'))return null;
      if(!local&&/^(?:127\.|0\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|\[|localhost\.)/.test(url.hostname))return null;
      return {url,local};
    }catch{return null;}
  }
  ipcMain.handle('desktop:site',(event,action,arg={})=>{
    if(event.sender!==win?.webContents||event.senderFrame!==event.sender.mainFrame||!fromBackendPage(event))return false;
    if(action==='close'){closeSite();return true;}
    if(action==='open'){
      const site=siteURL(arg.url),bounds=siteBounds(arg.bounds);
      if(!site||!bounds)return false;
      closeSite();
      const partition='site-'+require('node:crypto').randomUUID();
      const isolated=session.fromPartition(partition,{cache:false});
      isolated.setPermissionRequestHandler((_wc,_permission,reply)=>reply(false));
      isolated.setPermissionCheckHandler(()=>false);
      isolated.on('will-download',e=>e.preventDefault());
      const allowed=raw=>{
        const target=siteURL(raw);
        return target && (target.url.origin===site.url.origin||!site.local&&!target.local);
      };
      isolated.webRequest.onBeforeRequest((details,reply)=>{
        const raw=details.url;
        // Dev servers may establish a hot-reload socket only on their explicit origin.
        const url=raw.replace(/^ws(s?):/,'http$1:');
        reply({cancel:!(allowed(url)||/^(?:blob:|data:)/.test(raw)&&details.resourceType!=='mainFrame')});
      });
      const view=new WebContentsView({webPreferences:{partition,sandbox:true,nodeIntegration:false,contextIsolation:true,webSecurity:true,
        defaultEncoding:'UTF-8',allowRunningInsecureContent:false,webviewTag:false,devTools:false,disableDialogs:true}});
      // An unpainted guest is white by default. Keep the host visible until the
      // document is ready and remember if an overlay covered it during load.
      view.setVisible(false);
      // Match the standard light browser canvas under transparent pages with default black text.
      view.setBackgroundColor('#ffffff');
      const wc=view.webContents;
      guest={view,owner:win,ready:false,visible:true};
      wc.on('dom-ready',()=>{
        if(guest?.view!==view)return;
        guest.ready=true;
        if(guest.visible)view.setVisible(true);
      });
      const notify=(status,url=wc.getURL())=>{
        if(guest?.view!==view||event.sender.isDestroyed())return;
        event.sender.send('desktop:site-state',{status,url:allowed(url)?url:site.url.href,back:wc.navigationHistory.canGoBack(),forward:wc.navigationHistory.canGoForward()});
      };
      wc.setWindowOpenHandler(()=>({action:'deny'}));
      wc.on('will-navigate',(e,url)=>{if(!allowed(url)){e.preventDefault();notify('blocked');}});
      wc.on('did-navigate',(_e,url)=>notify('ready',url));
      wc.on('did-finish-load',()=>notify('ready'));
      wc.on('did-navigate-in-page',(_e,url,main)=>{if(main)notify('ready',url);});
      wc.on('did-fail-load',(_e,code,_text,_url,main)=>{if(main&&code!==-3)notify('failed');});
      wc.on('render-process-gone',()=>{notify('failed');closeSite();});
      win.contentView.addChildView(view);
      view.setBounds(bounds);
      void wc.loadURL(site.url.href).catch(()=>{if(guest?.view===view)notify('failed');});
      return true;
    }
    if(!guest)return false;
    const wc=guest.view.webContents;
    if(action==='bounds'){
      const bounds=siteBounds(arg);
      if(bounds)guest.view.setBounds(bounds);
      if(guest.visible!==!!bounds){
        guest.visible=!!bounds;
        guest.view.setVisible(guest.ready&&guest.visible);
      }
    }else if(action==='back'&&wc.navigationHistory.canGoBack())wc.navigationHistory.goBack();
    else if(action==='forward'&&wc.navigationHistory.canGoForward())wc.navigationHistory.goForward();
    else if(action==='reload')wc.reload();
    return true;
  });
  // File data already passed the scoped explorer. The renderer cannot nominate a destination.
  ipcMain.handle('desktop:save-artifact', async (event, name, bytes) => {
    if (!fromBackendPage(event) || event.sender !== win?.webContents || event.senderFrame !== event.sender.mainFrame ||
        typeof name !== 'string' || !name || name.length>255 || /[\\/:*?"<>|\x00-\x1f]/.test(name) || /[ .]$/.test(name) ||
        !(bytes instanceof ArrayBuffer) || bytes.byteLength>64*1024*1024) throw Error('无效的文件请求');
    const result=await dialog.showSaveDialog(win,{title:'保存副本',defaultPath:path.join(dataRoot,name),
      properties:['showOverwriteConfirmation','dontAddToRecent']});
    if(result.canceled || !result.filePath)return false;
    await fs.promises.writeFile(result.filePath,Buffer.from(bytes));
    return true;
  });
  ipcMain.handle('desktop:save-transcript', async (event, id, text) => {
    const trusted = fromBackendPage(event) && event.sender === win?.webContents && event.senderFrame === event.sender.mainFrame;
    if (!trusted) throw Error('仅本机工作台可导出会话');
    const valid = typeof id === 'string' && /^[\w-]{1,128}$/.test(id) && typeof text === 'string' && Buffer.byteLength(text) <= 4 * 1024 * 1024;
    if (!valid) throw Error('无效的会话文字');
    const result = await dialog.showSaveDialog(win, {
      title: '导出会话文字', defaultPath: path.join(dataRoot, `conversation-${id}.json`),
      filters: [{ name: '会话文字 JSON', extensions: ['json'] }], properties: ['showOverwriteConfirmation', 'dontAddToRecent'],
    });
    if (result.canceled || !result.filePath) return false;
    await fs.promises.writeFile(result.filePath, text, 'utf8');
    return true;
  });
  ipcMain.handle('desktop:pick-folder', async (event, initial) => {
    if (!fromBackendPage(event)) return null;
    const start = typeof initial === 'string' && initial.length < 1000 && path.isAbsolute(initial) && fs.existsSync(initial) ? initial : undefined;
    const result = await dialog.showOpenDialog(win && win.isVisible() ? win : undefined, {
      title: '选择项目文件夹', buttonLabel: '使用此文件夹', defaultPath: start, properties: ['openDirectory', 'createDirectory', 'dontAddToRecent'],
    });
    return result.canceled || !result.filePaths[0] ? null : result.filePaths[0];
  });
  ipcMain.handle('desktop:connect-host', async (event, input) => {
    if (!fromBackendPage(event) || event.sender !== win.webContents || event.senderFrame !== event.sender.mainFrame) throw Error('仅本机工作台可连接远程主机');
    const connection = await require('./ssh-host.js').connectHost(input);
    let remote;
    try {
      const partition = 'remote-' + require('node:crypto').randomUUID();
      const isolated = session.fromPartition(partition, { cache: false });
      isolated.setPermissionRequestHandler((_wc, _permission, reply) => reply(false));
      remote = new BrowserWindow({ width: 1200, height: 800, icon: ICON, title: '远程：' + connection.host,
        webPreferences: { session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false } });
      applyWindowIdentity(remote);
      remote.on('page-title-updated', event => event.preventDefault());
      remote.on('closed', () => { void connection.stop(); });
      connection.done.then(() => { if (!remote.isDestroyed()) remote.destroy(); });
      const guard = (event, url) => { if (new URL(url).origin !== connection.origin) event.preventDefault(); };
      remote.webContents.on('will-navigate', guard);
      remote.webContents.on('will-redirect', guard);
      remote.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      await remote.loadURL(connection.url);
      return true;
    } catch { if (remote) { if (!remote.isDestroyed()) remote.destroy(); } void connection.stop(); throw Error('远程工作台窗口打开失败'); }
  });
  ipcMain.handle('desktop:open-folder', async (event, dir) => {
    if (!fromBackendPage(event)) return false;
    const target = folderToOpen(dir);
    if (!target) return false;
    return (await shell.openPath(target)) === '';
  });
  ipcMain.handle('shell:failure', (event) => (fromShellPage(event) ? failure : null));
  ipcMain.handle('shell:status', (event) => {
    if (!fromShellPage(event)) return null;
    const now = Date.now();
    return { ...startupStatus, stage: STARTUP_STEPS[startupStatus.step - 1], elapsedMs: now - shellStartedAt, stageMs: now - startupStatus.stageStartedAt };
  });
  ipcMain.on('shell:retry', (event) => {
    if (!fromShellPage(event) || !backend) return;
    failure = null;
    if (win) void win.loadURL(pageUrl('loading.html'));
    backend.retry();
  });
  ipcMain.on('shell:open-log', (event) => {
    if (!fromShellPage(event) || !backend) return;
    void shell.openPath(fs.existsSync(backend.logFile) ? backend.logFile : path.dirname(backend.logFile));
  });

  /* ---------- lifecycle ---------- */
  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-attach-webview', (event) => event.preventDefault());
  });

  app.on('before-quit', (event) => {
    if (updating && !cleanedUp) { event.preventDefault(); return; }
    quitting = true;
    if (cleanedUp || !backend) return;
    event.preventDefault();
    if (backend.stopRequested) return;
    backend.stopRequested = true;
    const pid = backend.child && backend.child.pid;
    shellLog(`quit requested; stopping backend pid ${pid}`);
    backend.stop().then(({ forced }) => shellLog(`backend pid ${pid} stopped forced=${forced}`)).finally(() => { cleanedUp = true; app.quit(); });
  });
  app.on('window-all-closed', () => { /* stay in the tray */ });

  app.whenReady().then(async () => {
    stage('ready');
    session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
      if (permission === 'media') {
        const allow = wc === win?.webContents && details.isMainFrame !== false && isBackendUrl(details.requestingUrl || wc.getURL()) &&
          audioGrantUntil > Date.now() && details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio';
        if (allow) audioGrantUntil = 0;
        callback(!!allow);
        return;
      }
      const allowed = ['clipboard-sanitized-write', 'fullscreen'];
      callback(allowed.includes(permission) && isBackendUrl(details.requestingUrl || wc.getURL()));
    });
    createWindow();
    stage('window');
    createTray();
    stage('tray');
    if (!dataRoot) { showFailure(location.error); return; }
    backend.on('ready', (url) => {
      stage('service');
      failure = null;
      backendOrigin = new URL(url).origin;
      shellLog(`backend ready at ${backendOrigin} (pid ${backend.child && backend.child.pid}) after ${Date.now() - shellStartedAt} ms`);
      setStartupStep(3, '后端已就绪，正在加载界面…');
      if (win) {
        const wc = win.webContents;
        const timed = releaseInventory && buildInfo?.buildId === launchId &&
          process.env.HARNESS_TRUTINA_OFFLINE === '1' && process.env.TRUTINA_INPUT_TIMING === '1';
        if (timed) {
          delete process.env.TRUTINA_INPUT_TIMING;
          let errors = 0;
          wc.on('console-message', (details) => {
            if (details.level === 'error') shellLog('renderer error count=' + ++errors);
          });
          wc.on('render-process-gone', () => shellLog('timed renderer gone'));
          void win.loadURL(backendOrigin + '/')
            .then(() => { stage('loaded'); return probeEditor(wc, backendOrigin, launchId); })
            .then(result => { stage('probe'); shellLog('input timing ' + JSON.stringify({ ...result, errors, stages })); })
            .catch(() => shellLog('input timing refused'));
        } else void win.loadURL(backendOrigin + '/');
      }
    });
    backend.on('restarting', ({ failures }) => { backendOrigin = null; setStartupStep(2, `后端已退出，正在第 ${failures + 1} 次启动…`); if (win) void win.loadURL(pageUrl('loading.html')); });
    backend.on('failed', ({ reason }) => { shellLog(`backend failed: ${reason}`); showFailure(reason); });
    backend.on('exit', ({ code, signal, wasReady }) => shellLog(`backend exited code=${code} signal=${signal} wasReady=${wasReady}`));
    shellLog(`start dataRoot=${dataRoot} source=${location.source} backend=${backendCli}`);
    if (releaseInventory) {
      setStartupStep(1, '正在校验已安装构建…');
      try { stage('inventory'); await releaseInventory(); backend.admitted = true; stage('checked'); }
      catch (error) { showFailure(error.message); return; }
      if (backend.stopRequested) return;
    }
    setStartupStep(2, '正在启动后端服务（首次启动或刚更新时较慢）…');
    stage('spawn');
    backend.start();
    stage('spawned');
    // Disk discovery is independent of admission and must not compete with the first renderer.
    const deferredChecks = setTimeout(() => {
      if (quitting) return;
      void offerSystemDriveMove();
      checkDiskSpace();
    }, 4500);
    deferredChecks.unref();
    setInterval(checkDiskSpace, 10 * 60_000).unref();
  });
}
