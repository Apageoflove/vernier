'use strict';
/* electron-builder config. The backend ships as plain files in resources/backend (outside asar) because it runs under ELECTRON_RUN_AS_NODE. */
const fs = require('node:fs');
const path = require('node:path');

if (process.platform === 'win32') require('./windows-package.cjs')();

const harnessRoot = path.resolve(__dirname, '..');
// Kept at the same relative position as in the repo so src/**'s `../../../pi-agent/...` imports still resolve.
const piAgentDir = process.env.HARNESS_PI_AGENT_DIR
  || path.resolve(harnessRoot, '..', 'pi-agent', 'npm-global', 'node_modules', '@earendil-works', 'pi-coding-agent');

const common = ['!**/.git/**', '!**/.github/**', '!**/*.test.*', '!**/tests/**', '!**/test/**', '!**/__tests__/**'];

const archNames = { 0: 'ia32', 1: 'x64', 2: 'armv7l', 3: 'arm64', 4: 'universal' };
const testDirs = new Set(['.git', '.github', 'test', 'tests', '__tests__', '.bin']);

/** Copy filter for pi-coding-agent: no tests or VCS data, and only the pi-tui native prebuild of the target. */
function piFilter(platform, arch) {
  return (src) => {
    const parts = src.split(/[\\/]/);
    const name = parts[parts.length - 1];
    // Source maps are build diagnostics. On exFAT each file takes at least one allocation unit.
    if (name.endsWith('.map')) return false;
    if (testDirs.has(name) || /\.test\.[cm]?[jt]s$/.test(name)) return false;
    const n = parts.lastIndexOf('native');
    if (n > 0 && parts[n - 1] === 'pi-tui') {
      const os = parts[n + 1];
      if (os && os !== platform) return false;
      const build = parts[n + 3];
      if (parts[n + 2] === 'prebuilds' && build && build !== `${platform}-${arch}`) return false;
    }
    return true;
  };
}

/**
 * electron-builder drops every node_modules directory from extraResources, and pi-coding-agent
 * depends on its nested node_modules, so it is copied here after packing instead.
 */
async function afterPack(context) {
  const platform = context.electronPlatformName;
  const arch = archNames[context.arch] || String(context.arch);
  const resources = platform === 'darwin'
    ? path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
    : path.join(context.appOutDir, 'resources');
  const dest = path.join(resources, 'backend', 'pi-agent', 'npm-global', 'node_modules', '@earendil-works', 'pi-coding-agent');
  if (!fs.existsSync(path.join(piAgentDir, 'package.json'))) throw new Error(`pi-coding-agent not found at ${piAgentDir} (set HARNESS_PI_AGENT_DIR)`);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(piAgentDir, dest, { recursive: true, dereference: true, filter: piFilter(platform, arch) });
  const knowledgeBundle = process.env.HARNESS_KNOWLEDGE_VECTOR_ROOT;
  if (platform === 'win32' && arch === 'x64' && knowledgeBundle) {
    const target = path.join(resources, 'backend', 'harness', 'knowledge-vector-runtime');
    fs.cpSync(knowledgeBundle, target, { recursive: true, dereference: true });
  }
}

function backendResources() {
  return [
    { from: path.join(harnessRoot, 'src'), to: 'backend/harness/src', filter: ['**/*', ...common] },
    { from: path.join(harnessRoot, 'workbench'), to: 'backend/harness/workbench', filter: ['**/*', ...common] },
    { from: path.join(harnessRoot, 'package.json'), to: 'backend/harness/package.json' },
  ];
}

module.exports = {
  appId: 'com.trutina.desktop',
  productName: 'Trutina',
  executableName: 'trutina',
  copyright: 'Trutina',
  artifactName: 'trutina-${version}-${arch}.${ext}',
  directories: { output: 'dist', buildResources: 'assets' },
  files: ['main.js', 'local-version.js', 'preload.js', 'backend.js', 'data-root.js', 'cache-policy.js', 'disk-space.js', 'window-policy.js', 'context-menu.js', 'open-folder.js', 'ssh-host.js', 'tray-icon.js', 'pages/**', 'assets/icon.png', 'assets/icon.ico', 'assets/tray/*.png', 'package.json', '!dev/**', '!test/**', '!dist/**', '!.dev-data/**'],
  asar: true,
  afterPack,
  // Reuse the Electron unpacked by npm on a Windows build host instead of downloading the zip again.
  ...(process.platform === 'win32' && fs.existsSync(path.join(__dirname, 'node_modules', 'electron', 'dist', 'electron.exe'))
    ? { electronDist: path.join(__dirname, 'node_modules', 'electron', 'dist') } : {}),
  npmRebuild: false,
  nodeGypRebuild: false,
  buildDependenciesFromSource: false,
  icon: 'assets/icon.png',
  win: {
    target: [{ target: 'nsis', arch: ['x64'] }, { target: 'dir', arch: ['x64'] }],
    // Hand-built multi-size ICO (16-256): small sizes use the simplified mark instead of a downscale.
    icon: 'assets/icon.ico',
    extraResources: backendResources(),
  },
  portable: { artifactName: 'trutina-portable-${version}-${arch}.${ext}', unpackDirName: true },
  nsis: {
    guid: 'e7776287-152f-5d10-bffb-d9811c65d386',
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    allowElevation: false,
    installerLanguages: ['zh_CN'],
    language: '2052',
    shortcutName: 'Trutina',
    uninstallDisplayName: 'Trutina',
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    deleteAppDataOnUninstall: false,
    include: 'installer.nsh',
    installerIcon: 'assets/icon.ico',
    uninstallerIcon: 'assets/icon.ico',
    artifactName: 'trutina-setup-${version}-${arch}.${ext}',
  },
  mac: { icon: 'assets/icon-mac.png' },
  linux: {
    target: [{ target: 'deb', arch: ['x64'] }, { target: 'AppImage', arch: ['x64'] }],
    category: 'Development',
    maintainer: 'Trutina <trutina@localhost>',
    synopsis: 'Trutina 桌面版',
    icon: 'assets/icon.png',
    executableName: 'trutina',
    syncDesktopName: true,
    artifactName: 'trutina-${version}-${arch}.${ext}',
    desktop: { entry: { Name: 'Trutina', Comment: 'Trutina 桌面版', StartupWMClass: 'trutina' } },
    extraResources: backendResources(),
  },
  deb: {
    packageName: 'trutina',
    // Git supplies worktrees and shell undo. The desktop also works without it.
    recommends: ['libappindicator3-1', 'git'],
    // electron-builder defaults plus libraries Electron loads at startup; Ubuntu 24.04 renamed libasound2 to libasound2t64.
    depends: ['libgtk-3-0', 'libnotify4', 'libnss3', 'libxss1', 'libxtst6', 'xdg-utils', 'libatspi2.0-0', 'libuuid1', 'libsecret-1-0', 'libgbm1', 'libasound2 | libasound2t64'],
  },
};
