/** Run a dedicated browser test through the local Playwright installation (HARNESS_PLAYWRIGHT_ROOT or <dataRoot>/harness/tools). */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { canonicalFile, redact } from '../security/policy.ts';
import { minimalChildEnv } from '../chat/child-env.ts';
import { assertHarnessLocation, dataRoot, findPlaywrightRoot, samePath } from '../platform.ts';

const EXECUTION_TIMEOUT_MS = 30_000;
const OUTPUT_LIMIT_BYTES = 512_000;
const PLAYWRIGHT_CLI_RELATIVE = 'node_modules/@playwright/test/cli.js';

export type BrowserCaseResult = {
  pass: boolean;
  passed: number;
  total: number;
  skipped: number;
  exitCode: number;
  failedAssertions: boolean;
  digest: string;
  output: string;
};

type PlaywrightStats = {
  expected: number;
  total: number;
  received: number;
  skipped: number;
  unexpected: number;
  flaky: number;
};

/** Identify a source file that belongs to a web user flow by its dedicated filename. */
export function isWebFlowFile(path: string): boolean {
  return (
    isBrowserCase(path) ||
    /\.(?:e2e|web|browser)\.flow\.[cm]?[jt]sx?$/i.test(path) ||
    /\.(?:html|css|jsx|tsx|vue|svelte)$/i.test(path)
  );
}

/** Identify a Playwright browser test by its dedicated spec or test filename. */
export function isBrowserCase(path: string): boolean {
  return /\.(?:e2e|web|browser)\.(?:spec|test)\.[cm]?[jt]sx?$/i.test(path);
}

/** Execute one exact browser case and derive its verdict from the Playwright JSON report. */
export async function runBrowserCase(
  project: string,
  absoluteCase: string,
  runtime: string,
): Promise<BrowserCaseResult> {
  const projectRoot = validateWorkspaceDirectory(project, 'project directory');
  const runtimeRoot = validateWorkspaceDirectory(runtime, 'runtime');
  const runtimeBase = realpathSync.native(dataRoot());
  if (samePath(runtimeRoot, runtimeBase)) throw new Error('browser runtime must be below the data root');
  canonicalFile(runtimeBase, runtimeRoot);
  if (!isBrowserCase(absoluteCase)) {
    throw new Error(`browser case filename must be dedicated: ${basename(absoluteCase)}`);
  }

  const casePath = canonicalFile(projectRoot, absoluteCase);
  if (!existsSync(casePath) || !lstatSync(casePath).isFile()) return failure('browser case must be an existing file');
  const tools = findPlaywrightRoot();
  if (!tools) return failure('未找到 Playwright（设置 HARNESS_PLAYWRIGHT_ROOT）');
  const cliPath = canonicalFile(join(tools, 'playwright'), PLAYWRIGHT_CLI_RELATIVE);
  if (!existsSync(cliPath)) {
    return failure(`missing Playwright Test runtime dependency: ${cliPath}`);
  }

  const evidenceDirectory = await mkdtemp(join(runtimeRoot, 'web-evidence-'));
  const reportPath = join(evidenceDirectory, 'report.json');
  const outputDirectory = join(evidenceDirectory, 'test-results');
  const configPath = join(evidenceDirectory, 'playwright.config.ts');
  const config = [
    `export default {`,
    `  testDir: ${JSON.stringify(projectRoot)},`,
    `  testMatch: [new RegExp('^' + ${JSON.stringify(escapeRegExp(casePath))} + '$', ${JSON.stringify(process.platform === 'win32' ? 'i' : '')})],`,
    `  workers: 1,`,
    `  retries: 0,`,
    `  fullyParallel: false,`,
    `  reporter: [['json', { outputFile: ${JSON.stringify(reportPath)} }]],`,
    `  outputDir: ${JSON.stringify(outputDirectory)},`,
    `  use: { trace: 'retain-on-failure' },`,
    `};`,
    ``,
  ].join('\n');
  const configurationPath = canonicalFile(evidenceDirectory, 'playwright.config.ts', { write: true });
  if (existsSync(configurationPath)) {
    const previous = await readFile(configurationPath, 'utf8');
    if (previous !== config) {
      throw new Error(`evidence configuration changed unexpectedly: ${configurationPath}`);
    }
  } else {
    await writeFile(configurationPath, config, { encoding: 'utf8', mode: 0o644 });
  }

  return await executePlaywright(projectRoot, runtimeRoot, cliPath, configPath, reportPath, join(tools, 'browsers'));
}

/** Validate a workspace directory outside the protected roots without accepting reparse points. */
function validateWorkspaceDirectory(path: string, label: string): string {
  assertHarnessLocation(path, label);
  let real: string;
  try {
    real = realpathSync.native(path);
  } catch {
    throw new Error(`${label} must exist`);
  }
  assertHarnessLocation(real, label);
  if (!lstatSync(real).isDirectory()) throw new Error(`${label} must be a directory`);
  return real;
}

/** Spawn the pinned CLI with fixed arguments and parse its JSON evidence. */
async function executePlaywright(
  projectRoot: string,
  runtimeRoot: string,
  cliPath: string,
  configPath: string,
  reportPath: string,
  browserRoot: string,
): Promise<BrowserCaseResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, 'test', `--config=${configPath}`], {
      cwd: projectRoot,
      env: minimalChildEnv({
        HOME: runtimeRoot,
        USERPROFILE: runtimeRoot,
        APPDATA: runtimeRoot,
        LOCALAPPDATA: runtimeRoot,
        PLAYWRIGHT_BROWSERS_PATH: browserRoot,
      }),
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let stopped = false;
    const timer = setTimeout(() => {
      stopped = true;
      child.kill();
    }, EXECUTION_TIMEOUT_MS);
    const collect = (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > OUTPUT_LIMIT_BYTES) {
        stopped = true;
        child.kill();
        return;
      }
      chunks.push(chunk);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => void (async () => {
      clearTimeout(timer);
      const output = redact(Buffer.concat(chunks).toString('utf8'));
      const exitCode = stopped ? 124 : code ?? 1;
      const parsed = await readStats(reportPath);
      const pass =
        exitCode === 0 &&
        parsed.total > 0 &&
        parsed.total === parsed.received &&
        parsed.unexpected === 0 &&
        parsed.skipped === 0 &&
        parsed.flaky === 0;
      try {
        resolve({
          pass,
          passed: parsed.received,
          total: parsed.total,
          skipped: parsed.skipped + parsed.flaky,
          exitCode,
          failedAssertions: parsed.unexpected > 0,
          digest: createHash('sha256').update(output).digest('hex'),
          output,
        });
      } catch (error) {
        reject(error);
      }
    })());
  });
}

/** Read and validate Playwright's aggregate JSON report, failing closed on malformed evidence. */
async function readStats(reportPath: string): Promise<PlaywrightStats> {
  if (!existsSync(reportPath)) return zeroStats();
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(reportPath, 'utf8'));
  } catch {
    return zeroStats();
  }
  if (typeof parsed !== 'object' || parsed === null || !('stats' in parsed) || typeof parsed.stats !== 'object' || parsed.stats === null) return zeroStats();
  const stats = Object.fromEntries(Object.entries(parsed.stats));
  const values = ['expected', 'skipped', 'unexpected', 'flaky'].map((key) => typeof stats[key] === 'number' ? stats[key] : Number.NaN);
  if (values.some((value) => !Number.isSafeInteger(value) || value < 0)) {
    return zeroStats();
  }
  const [expected, skipped, unexpected, flaky] = values;
  const total = expected + skipped + unexpected + flaky;
  return { expected, total, received: expected, skipped, unexpected, flaky };
}

function zeroStats(): PlaywrightStats {
  return { expected: 0, total: 0, received: 0, skipped: 0, unexpected: 0, flaky: 0 };
}

/** Return a controlled failed result without executing an arbitrary program. */
function failure(message: string): BrowserCaseResult {
  return {
    pass: false,
    passed: 0,
    total: 0,
    skipped: 0,
    exitCode: 1,
    failedAssertions: false,
    digest: createHash('sha256').update(message, 'utf8').digest('hex'),
    output: message,
  };
}

/** Escape the native path for an exact file match. */
function escapeRegExp(path: string): string {
  return path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
