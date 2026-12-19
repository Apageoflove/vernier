// Stage an independently pinned Windows launcher. This tool never installs a candidate or starts Electron.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const sourceRoot = 'F:\\harness\\continuation-worktree';
const stageRoot = 'F:\\harness\\tmp\\trutina-sprint-1213\\desktop-entry';
const installRoot = 'F:\\harness\\trutina-launcher\\builders';
const dataProfile = 'F:\\harness\\trutina-permission-review-a1\\profile';
const nodePath = 'E:\\LLMLocal\\mcp\\runtime\\node\\node.exe';
const homeRoot = 'E:\\agent\\codex\\tmp\\trutina-desktop';
const system = 'C:\\Windows\\System32';
const ps = system + '\\WindowsPowerShell\\v1.0';
const digest = /^[0-9a-f]{64}$/;
// These pins are reviewed inputs, never learned from the files being checked.
const approved = Object.freeze({
  node: 'b3094d0b49f9ad602262a9921551737bb97637c05dd357a06ae98188d7290aa3',
  'desktop/electron-builder.config.cjs': '76ff8c8dbe1cb0e6ee09da6bc2c42f4169eb15c6bf7dd52bfae9a1bf48d0d8d7',
  'desktop/package-lock.json': 'fe0c1422250e5bedf776e83ce9e63d6b4d53fe7292606b1da1fef62af4e15cd2',
  'scripts/local-build-io.mjs': '930472c9f69159d928dd2d5565cfcd77ed212ec86a423cdefce25aa8a33545ba',
  'scripts/local-build-package.mjs': '8f7523645f3ded454581ab9ceaba025dd2274f2c4ca473c1b5582187d15fa423',
  'scripts/local-build-selector.mjs': '1d74f7c645bc869e5e0341e395fc8e5d06c8e2f1f2582f04c53a70eb94ec6403',
  'scripts/local-build.mjs': '9c9950af23e8a7dd4a5905f759dc96e4ad580786c471f014359c9b7471d9cb08',
});
const names = Object.keys(approved).filter(key => key.startsWith('scripts/')).map(key => path.basename(key)).sort();
// Keep the executable outside the four-file builder and outside every candidate generation.
const verifier = Object.freeze({
  source: 'ba9affbe10c1ba5d42c4e1f3d87693ffd327d8330a054e3bdb2b0aab8f92b757',
  executable: 'b9a00670a25b5340bc24342f458e7397b0d3879129d6d3e14c105dc0f98ab977',
});
const verifierSource = path.join(sourceRoot, 'scripts', 'verified-package.cs');
const verifierDir = path.join(path.dirname(installRoot), 'verifiers', verifier.executable);
const verifierExe = path.join(verifierDir, 'VerifiedPackage.exe');

/** Validate ancestors before traversing or creating a directory, including junctions on Windows. */
function directory(dir, create = false) {
  let current = path.parse(dir).root;
  for (const name of dir.slice(current.length).split(path.sep)) {
    current = path.join(current, name);
    if (create && !fs.lstatSync(current, { throwIfNoEntry: false })) fs.mkdirSync(current);
    if (!fs.lstatSync(current).isDirectory()) throw new Error('unsafe directory link: ' + current);
  }
  if (path.relative(dir, fs.realpathSync.native(dir))) throw new Error('unsafe directory redirect: ' + dir);
}

/** Hash and, for small recipe files only, retain the bytes read from the checked handle. */
function readPinned(file, expected, retain = false) {
  directory(path.dirname(file));
  const before = fs.lstatSync(file, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || path.relative(file, fs.realpathSync.native(file))) {
    throw new Error('unsafe link or device: ' + file);
  }
  if (before.size > (retain ? 1024n * 1024n : 256n * 1024n * 1024n)) throw new Error('oversize input: ' + file);
  const fd = fs.openSync(file, 'r');
  try {
    const hash = createHash('sha256');
    const block = Buffer.allocUnsafe(Math.min(Number(before.size), 1024 * 1024));
    let size = 0;
    while (size < before.size) {
      const n = fs.readSync(fd, block, retain ? size : 0, Math.min(block.length, Number(before.size) - size));
      if (!n) throw new Error('short read: ' + file);
      hash.update(block.subarray(retain ? size : 0, (retain ? size : 0) + n));
      size += n;
    }
    for (const info of [fs.fstatSync(fd, { bigint: true }), fs.lstatSync(file, { bigint: true })]) {
      if (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'nlink'].some(key => before[key] !== info[key])) {
        throw new Error('input changed: ' + file);
      }
    }
    if (hash.digest('hex') !== expected) throw new Error('digest mismatch: ' + file);
    if (retain) return block;
  } finally {
    fs.closeSync(fd);
  }
}

/** Exclusive writes only. Existing matching bytes may be independently verified, never replaced. */
function publish(file, bytes, hash) {
  directory(path.dirname(file), true);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) {
    const fd = fs.openSync(file, 'wx', 0o600);
    try {
      if (fs.writeSync(fd, bytes) !== bytes.length) throw new Error('short write: ' + file);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
  }
  readPinned(file, hash);
}

/** An explicit allowlist prevents ambient loaders, external script hooks or prior boot credentials from propagating. */
function environment(home) {
  const at = dir => path.join(home, dir);
  return {
    SystemRoot: 'C:\\Windows', SystemDrive: 'C:', windir: 'C:\\Windows', ComSpec: system + '\\cmd.exe',
    PATH: [system, ps, path.dirname(nodePath), 'E:\\Must_System\\Git\\Git\\cmd', 'E:\\Must_System\\Anaconda'].join(';'),
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    PSModulePath: ps + '\\Modules', PSModuleAnalysisCachePath: at('cache\\powershell\\analysis'),
    POWERSHELL_TELEMETRY_OPTOUT: '1', DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_CLI_HOME: at('dotnet'),
    HOME: home, USERPROFILE: home, HOMEDRIVE: 'E:', HOMEPATH: home.slice(2),
    APPDATA: at('roaming'), LOCALAPPDATA: at('local'), TEMP: at('temp'), TMP: at('temp'), TMPDIR: at('temp'),
    XDG_CACHE_HOME: at('cache'), XDG_CONFIG_HOME: at('config'), XDG_STATE_HOME: at('state'), XDG_DATA_HOME: at('data'),
    npm_config_cache: at('cache\\npm'), npm_config_userconfig: at('config\\npmrc'), npm_config_prefix: at('npm'),
    PI_CODING_AGENT_DIR: at('pi'), NODE_DISABLE_COMPILE_CACHE: '1', ELECTRON_CACHE: at('cache\\electron'),
    ELECTRON_BUILDER_CACHE: at('cache\\electron-builder'), PLAYWRIGHT_BROWSERS_PATH: at('cache\\playwright'),
    PIP_CACHE_DIR: at('cache\\pip'), UV_CACHE_DIR: at('cache\\uv'), PYTHONPYCACHEPREFIX: at('cache\\py'),
    HARNESS_PROTECT_SYSTEM_DRIVE: '1', PORTABLE_EXECUTABLE_DIR: dataProfile,
  };
}

/** Build a single, fixed PowerShell command with no stdin, argv, profile or environment-sourced script path. */
function template({ source, node, pins, target, env }, trustId) {
  const checks = Object.keys(approved).map(key => [key === 'node' ? node : path.join(source, key), pins[key]]);
  for (const name of names) checks.push([path.join(target, name), pins['scripts/' + name]]);
  const production = source === sourceRoot;
  if (production) checks.push([verifierSource, verifier.source], [verifierExe, verifier.executable]);
  const action = production ? 'verified-boot' : 'boot';
  // Hold read-only, deny-write handles across hashing and child startup to prevent a path swap.
  const script = [
    "$ErrorActionPreference='Stop';$handles=@();try{",
    "function CheckPath($file){$parts=@();for($p=$file;$p;$p=[IO.Path]::GetDirectoryName($p)){$parts=@($p)+$parts};",
    "foreach($p in $parts){if([IO.File]::GetAttributes($p) -band 1024){throw ('LINK: '+$p)}}};",
    "function CheckPin($file,$pin){CheckPath $file;",
    "$h=[IO.File]::Open($file,'Open','Read','Read');$script:handles+=$h;",
    "if((Get-FileHash -InputStream $h -Algorithm SHA256).Hash -ne $pin){throw ('HASH: '+$file)}};",
    "$b='" + target + "';$s='" + path.join(source, 'scripts') + "';",
    "CheckPath $b;CheckPath $s;",
    ...(production ? ["$vdir='" + verifierDir + "';CheckPath $vdir;",
      "if([IO.Directory]::GetFileSystemEntries($vdir).Length -ne 1){throw 'RECIPE: unexpected verifier files'};"] : []),
    "if([IO.Directory]::GetFileSystemEntries($b).Length -ne 4 -or [IO.Directory]::GetFiles($s,'local-build*.mjs').Length -ne 4){throw 'RECIPE: unexpected builder files'};",
    ...checks.map(([file, hash]) => "CheckPin '" + file + "' '" + hash + "';"),
    "$i=New-Object System.Diagnostics.ProcessStartInfo;$i.UseShellExecute=$false;$i.RedirectStandardOutput=$true;",
    "$i.WorkingDirectory=$b;$i.FileName='" + node + "';$i.Arguments='--disable-warning=ExperimentalWarning local-build.mjs " + action + " " + trustId + "';",
    "$i.EnvironmentVariables.Clear();foreach($k in '" + Object.keys(env).join(',') + "'.Split(',')){$i.EnvironmentVariables[$k]=[Environment]::GetEnvironmentVariable($k)};",
    "$app=[Diagnostics.Process]::Start($i);$raw=$app.StandardOutput.ReadToEnd();$app.WaitForExit();",
    "if($app.ExitCode -ne 0){throw ('BOOT: exit '+$app.ExitCode)};$v=ConvertFrom-Json -InputObject $raw;",
    "if($v.buildId -isnot [string] -or $v.buildId -cnotmatch '^[a-f0-9]{64}\\z' -or ($v.pid -isnot [int] -and $v.pid -isnot [long]) -or $v.pid -le 0 -or $v.action -isnot [string] -or $v.action -cnotin @('ready','activation-requested')){throw 'BOOT: missing verified launch result'};",
    "if($v.action -ceq 'ready' -and ($v.trustId -isnot [string] -or $v.trustId -cne '" + trustId + "')){throw 'TRUST: result mismatch'};",
    "}catch{[Console]::Error.WriteLine(('Trutina: '+$_.Exception.Message));exit 1}finally{foreach($h in $handles){$h.Dispose()}};exit 0",
  ].join('');
  const clear = ['NODE_OPTIONS', 'NODE_PATH', 'NODE_COMPILE_CACHE', 'ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ASAR',
    'ELECTRON_OVERRIDE_DIST_PATH', 'HARNESS_DESKTOP_BACKEND', 'COR_ENABLE_PROFILING',
    'COR_PROFILER', 'COR_PROFILER_PATH', 'CORECLR_ENABLE_PROFILING', 'DOTNET_STARTUP_HOOKS', 'OPENSSL_CONF', 'OPENSSL_MODULES'];
  const lines = [
    '@echo off', 'setlocal EnableExtensions DisableDelayedExpansion',
    ...clear.map(key => 'set "' + key + '="'),
    ...Object.entries(env).map(([key, value]) => 'set "' + key + '=' + value + '"'),
    ':retry', 'cd /d "' + system + '" || goto failure',
    '"' + ps + '\\powershell.exe" -NoLogo -NoProfile -NonInteractive -Command "' + script + '"',
    'if errorlevel 1 goto failure', 'if errorlevel 0 exit /b 0', ':failure',
    'echo Trutina could not start. Check the diagnostic above. No fallback was started.',
    '"' + system + '\\choice.exe" /C RX /N /M "[R] Retry   [X] Exit "',
    'if errorlevel 2 exit /b 1', 'if errorlevel 1 goto retry', 'exit /b 1', '',
  ];
  if (lines.some(line => line.length >= 8191 || /[%\r\n]/.test(line))) throw new Error('unsafe command length or expansion');
  return Buffer.from(lines.join('\r\n'), 'ascii');
}

/** The only injectable fixture is isolated under the caller's E-drive temporary directory. */
function locations(trustId, fixture) {
  if (typeof trustId !== 'string' || !digest.test(trustId)) throw new Error('invalid trustId');
  if (!fixture) {
    if (process.platform !== 'win32' || path.relative(nodePath, process.execPath) ||
        path.relative(path.join(sourceRoot, 'scripts'), import.meta.dirname)) throw new Error('unexpected entry runtime or path');
    return { source: sourceRoot, node: nodePath, pins: approved, dir: path.join(stageRoot, trustId),
      target: path.join(installRoot, trustId), home: homeRoot, inspect: spawnSync };
  }
  const { root, pins, inspect } = fixture;
  if (typeof root !== 'string' || !/^E:\\[a-z0-9_.\\-]+$/i.test(root) || path.resolve(root) !== root ||
      path.dirname(root) !== process.env.TEMP || !/^desktop-entry-[a-z0-9]+$/i.test(path.basename(root)) ||
      typeof inspect !== 'function') throw new Error('unsafe sandbox path or inspector');
  if (Object.keys(approved).some(key => typeof pins[key] !== 'string' || !digest.test(pins[key]))) throw new Error('invalid pin');
  const dir = path.join(root, 'stage', trustId);
  return { source: path.join(root, 'worktree'), node: path.join(root, 'node.exe'), pins: { ...pins }, inspect,
    dir, target: path.join(dir, 'builder'), home: path.join(root, 'profile') };
}

/** Require exactly the fixed four scripts in both the source recipe and the staged independent directory. */
function checkInputs(plan, builder) {
  const { source, node, pins } = plan;
  readPinned(node, pins.node);
  if (source === sourceRoot) readPinned(verifierSource, verifier.source);
  for (const key of Object.keys(approved)) {
    if (key !== 'node' && !key.startsWith('scripts/')) readPinned(path.join(source, key), pins[key]);
  }
  const origin = path.join(source, 'scripts');
  directory(origin);
  const files = fs.readdirSync(origin).filter(name => /^local-build.*\.mjs$/i.test(name)).sort();
  if (files.join('|') !== names.join('|')) throw new Error('unexpected recipe scripts');
  if (builder) {
    directory(builder);
    if (fs.readdirSync(builder).sort().join('|') !== names.join('|')) throw new Error('unexpected independent recipe files');
  }
  return names.map(name => {
    const hash = pins['scripts/' + name];
    const bytes = readPinned(path.join(origin, name), hash, true);
    if (builder) readPinned(path.join(builder, name), hash);
    return { name, hash, bytes };
  });
}

/** Generate only an offline, write-once candidate. The separate operator installs the reviewed pair. */
export function stageCandidate(trustId, fixture) {
  const plan = locations(trustId, fixture);
  const { node, dir, home, inspect, target } = plan;
  const inputs = checkInputs(plan);
  const builder = path.join(dir, 'builder');
  const command = path.join(dir, 'launch.cmd');
  const env = environment(home);
  const bytes = template({ ...plan, env }, trustId);
  const commandSha256 = createHash('sha256').update(bytes).digest('hex');
  for (const folder of [env.TEMP, env.APPDATA, env.LOCALAPPDATA, path.dirname(env.PSModuleAnalysisCachePath)]) directory(folder, true);
  for (const input of inputs) publish(path.join(builder, input.name), input.bytes, input.hash);
  checkInputs(plan, builder);
  const result = inspect(node, ['--disable-warning=ExperimentalWarning', path.join(builder, 'local-build.mjs'), 'inspect'],
    { cwd: builder, env, encoding: 'utf8', shell: false, windowsHide: true, timeout: 180000, stdio: ['ignore', 'pipe', 'inherit'] });
  if (result.error || result.status !== 0) throw new Error('offline inspect failed', { cause: result.error });
  const receipt = JSON.parse(result.stdout);
  if (receipt?.trustId !== trustId || !digest.test(receipt.buildId)) throw new Error('inspect trust or build identity mismatch');
  checkInputs(plan, builder);
  publish(command, bytes, commandSha256);
  return { trustId, buildId: receipt.buildId, builder, command, commandSha256, target };
}

/** Read-only diagnostic for the operator before generating a candidate. No builder code is imported. */
export function checkRecipe() {
  checkInputs({ source: sourceRoot, node: nodePath, pins: approved });
  return approved;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== 'stage' || !digest.test(args[1])) {
    console.error(JSON.stringify({ code: 'USAGE', error: 'desktop-entry.mjs stage <trustId>' }));
    process.exitCode = 1;
  } else {
    try {
      console.log(JSON.stringify(stageCandidate(args[1])));
    } catch (error) {
      console.error(JSON.stringify({ code: 'STAGING_FAILED', error: error.message }));
      process.exitCode = 1;
    }
  }
}
