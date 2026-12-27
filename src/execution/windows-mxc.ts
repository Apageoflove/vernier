/** Build and verify restricted Windows ProcessContainer requests for the host's native executor. */
import { execFile } from 'node:child_process';
import { minimalChildEnv } from '../chat/child-env.ts';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { win32 as path } from 'node:path';

// Shared host installation. An explicit override must still pass the digest and capability checks below.
export const desktopExecutor = path.normalize('E:/agent/codex/tmp/trutina-desktop/tools/wxc-exec.exe');
export const desktopNode = path.normalize('E:/LLMLocal/mcp/runtime/node/node.exe');

type MxcRequestInput = {
  executable: string;
  argv: readonly string[];
  cwd: string;
  scratch: string;
  readRoots: readonly string[];
  deniedReadRoots?: readonly string[];
  systemRoot: string;
  timeoutMs: number;
};

/** Accept only explicit local disk paths so the policy cannot reinterpret a device or remote name. */
function localPath(value: string): string {
  if (!/^[a-z]:[\\/]/i.test(value) || /[:\p{Cc}]/u.test(value.slice(2))) {
    throw new Error('MXC requires an absolute local Windows path');
  }
  return path.normalize(value);
}

/** Compare normalized absolute paths without depending on the caller's current working directory. */
function within(root: string, value: string): boolean {
  const relation = path.relative(root.toLowerCase(), value.toLowerCase());
  return !path.isAbsolute(relation) && relation.split(path.sep)[0] !== '..';
}

/** Encode one argument according to the Windows backslash-and-quote argument rules. */
function quoteArgument(value: string): string {
  if (value.includes('\0')) throw new Error('MXC argument contains NUL');
  return '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&') + '"';
}

/** Allow directory traversal needed by the loader without granting contents of the ancestors. */
function enumerateAncestors(paths: readonly string[]): string[] {
  const parents = new Set<string>();
  for (const value of paths) {
    let parent = path.dirname(value);
    for (;;) {
      parents.add(parent);
      const next = path.dirname(parent);
      if (parent === next) break;
      parent = next;
    }
  }
  return [...parents];
}

/** Build the fixed MXC 1.0.0 request with one writable scratch directory and no ambient credentials. */
export function createMxcRequest(input: MxcRequestInput) {
  const executable = localPath(input.executable);
  const cwd = localPath(input.cwd);
  const scratch = localPath(input.scratch);
  const systemRoot = localPath(input.systemRoot);
  const systemDrive = path.parse(systemRoot).root;
  const readRoots = input.readRoots.map(localPath);
  const deniedReadRoots = (input.deniedReadRoots ?? []).map(localPath);
  if (within(systemDrive, scratch) || scratch === path.parse(scratch).root) {
    throw new Error('MXC writable scratch must be a directory outside the system drive');
  }
  if (readRoots.some(root => within(systemDrive, root) || within(root, scratch) || within(scratch, root))) {
    throw new Error('MXC read roots must be outside the system drive and the writable scratch');
  }
  if (deniedReadRoots.some(denied => !readRoots.some(root => within(root, denied) && !within(denied, root)))) {
    throw new Error('MXC denied read path must narrow an explicit read grant');
  }
  if (!within(scratch, cwd) && !readRoots.some(root => within(root, cwd))) {
    throw new Error('MXC working directory is outside the declared roots');
  }
  if ((within(systemDrive, executable) && !within(systemRoot, executable)) || within(scratch, executable)) {
    throw new Error('MXC executable is outside the allowed runtime paths');
  }
  if (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > 120_000) {
    throw new Error('MXC timeout must be between 1 and 120000 milliseconds');
  }
  const readonlyPaths = [...new Set([systemRoot, executable, ...readRoots])];
  const env = [
    ...['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR'].map(name => `${name}=${scratch}`),
    `SystemRoot=${systemRoot}`, `WINDIR=${systemRoot}`, `SystemDrive=${systemDrive.slice(0, 2)}`,
    `HOMEDRIVE=${scratch.slice(0, 2)}`, `HOMEPATH=${scratch.slice(2)}`, 'NODE_DISABLE_COMPILE_CACHE=1',
  ];
  return {
    version: '1.0.0', containment: 'processcontainer',
    process: { commandLine: [executable, ...input.argv].map(quoteArgument).join(' '), cwd, env,
      inheritDefaultEnv: false, timeout: input.timeoutMs },
    filesystem: { readwritePaths: [scratch], readonlyPaths,
      deniedPaths: [path.join(systemDrive, 'Users'), path.join(systemDrive, 'ProgramData'), ...deniedReadRoots] },
    processContainer: { filesystem: { enumeratePaths: enumerateAncestors([scratch, cwd, ...readonlyPaths]) },
      ui: { isolation: 'container', desktopSystemControl: false, ime: false, systemSettings: 'none' } },
    ui: { disable: false, clipboard: 'none', injection: false },
    network: { egress: { default: 'deny' }, ingress: { default: 'deny', hostLoopback: 'deny' } },
    telemetry: { enabled: false },
  } as const;
}

type Capabilities = {
  baseContainerApiPresent?: unknown;
  baseContainerSupportsDenyPaths?: unknown;
  baseContainerSupportsEnumeratePaths?: unknown;
  uiCapabilities?: Record<string, unknown>;
};

/** Refuse degraded containment tiers or missing path and desktop isolation capabilities. */
export function verifyMxcProbe(value: unknown): void {
  const observation = value as { tier?: unknown; needsDaclAugmentation?: unknown; warnings?: unknown; probes?: Capabilities } | null;
  const probe = observation?.probes;
  const requiredUi = ['canBlockClipboardRead', 'canBlockClipboardWrite', 'canBlockInputInjection', 'canBlockInputMethodChanges',
    'canBlockExternalUiObjects', 'canBlockGlobalUiNamespace', 'canBlockDesktopSwitching', 'canBlockLogoffOrShutdown',
    'canBlockSystemParameterChanges', 'canBlockDisplaySettingsChanges'];
  if (observation?.tier !== 'base-container' || observation?.needsDaclAugmentation !== false ||
      !Array.isArray(observation?.warnings) || observation.warnings.length || probe?.baseContainerApiPresent !== true ||
      probe.baseContainerSupportsDenyPaths !== true || probe.baseContainerSupportsEnumeratePaths !== true ||
      requiredUi.some(key => probe.uiCapabilities?.[key] !== true)) {
    throw new Error('Unsupported MXC native isolation capability; refusing to execute');
  }
}

type MxcInvocation = Omit<MxcRequestInput, 'systemRoot'> & {
  executor: string;
  runtimeRoot: string;
  signal?: AbortSignal;
  onData?: (data: Buffer) => void;
};
type MxcResult = { exitCode: number; stdout: string; stderr: string };

// Microsoft MXC SDK v1.2.0 Windows x64 executor, verified against the published npm archive.
const executorDigest = '9c2b91cee2a44e11b0b34a625effdbdfc241352385f720f2b309309289425f81';

/** Resolve physical paths before entering any policy or checking the executable identity. */
function physicalPath(input: string): string {
  return localPath(realpathSync.native(localPath(input)));
}

/** Run the exact native executable with bounded output and without the host's inherited environment. */
function callExecutor(executor: string, argv: string[], cwd: string, env: NodeJS.ProcessEnv, timeout: number,
  signal?: AbortSignal, onData?: (data: Buffer) => void): Promise<MxcResult> {
  return new Promise((resolve, reject) => {
    // The launcher gets only the vetted OS and scratch values plus managed cache folders.
    const child = execFile(executor, argv, { cwd, env: minimalChildEnv(env, {}), timeout, signal, maxBuffer: 512 * 1024, shell: false, windowsHide: true },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') {
          reject(new Error('MXC native executor did not complete', { cause: error }));
          return;
        }
        resolve({ exitCode: typeof error?.code === 'number' ? error.code : 0, stdout, stderr });
      });
    if (onData) {
      // execFile decodes the callback streams as UTF-8. The engine feeds bytes into TextDecoder.
      const forward = (chunk: string | Buffer) => onData(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
      child.stdout?.on('data', forward);
      child.stderr?.on('data', forward);
    }
  });
}

/** Launch one native sandbox after checking the pinned executable and the exact request's probe. */
export async function runWindowsMxc(input: MxcInvocation): Promise<MxcResult> {
  input.signal?.throwIfAborted();
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('MXC requires Windows x64');
  const executor = physicalPath(input.executor);
  const runtimeRoot = physicalPath(input.runtimeRoot);
  const scratch = physicalPath(input.scratch);
  if (!statSync(executor).isFile() || createHash('sha256').update(readFileSync(executor)).digest('hex') !== executorDigest) {
    throw new Error('MXC executor integrity check failed');
  }
  if (scratch.toLowerCase() === runtimeRoot.toLowerCase() || !within(runtimeRoot, scratch) ||
      !statSync(scratch).isDirectory() || readdirSync(scratch).length) {
    throw new Error('MXC scratch must be a fresh empty directory inside the runtime root');
  }
  const systemRoot = physicalPath(process.env.SystemRoot ?? 'C:\\Windows');
  const executable = physicalPath(input.executable);
  const cwd = physicalPath(input.cwd);
  const request = createMxcRequest({ ...input, cwd, executable, scratch, systemRoot, readRoots: input.readRoots.map(physicalPath) });
  const config = Buffer.from(JSON.stringify(request), 'utf8').toString('base64');
  if (config.length > 24_000) throw new Error('MXC request exceeds the bounded command line size');
  const env = Object.fromEntries(request.process.env.map(entry => {
    const separator = entry.indexOf('=');
    return [entry.slice(0, separator), entry.slice(separator + 1)];
  }));
  const params = ['--config-base64', config];
  const probe = await callExecutor(executor, ['--probe', ...params], scratch, env, 5_000, input.signal);
  if (probe.exitCode !== 0) throw new Error('MXC probe refused the isolation request');
  verifyMxcProbe(JSON.parse(probe.stdout));
  input.signal?.throwIfAborted();
  return callExecutor(executor, params, scratch, env, input.timeoutMs + 3_000, input.signal, input.onData);
}
