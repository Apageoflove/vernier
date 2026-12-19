/**
 * 校验候选产物并将仓库自带的评分程序交给显式注入的 runner。
 */
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

const reporterSource = readFileSync(new URL('./node-test-reporter.mjs', import.meta.url));
const reporterSpecifier = `data:text/javascript;base64,${reporterSource.toString('base64')}`;

/**
 * Requested process policy. The injected runner must enforce the write roots, temp routing,
 * network isolation and wall-clock limit when launching the candidate.
 *
 * @typedef {Readonly<{
 *   executable: string,
 *   argv: readonly string[],
 *   cwd: string,
 *   shell: false,
 *   readRoots: readonly string[],
 *   writeRoots: readonly string[],
 *   tempDir: string,
 *   timeoutMs: number
 * }>} CandidateRunSpec
 * @typedef {{exitCode: number | null, stdout: string, stderr: string}} CandidateRunResult
 * @typedef {(spec: CandidateRunSpec) => CandidateRunResult | Promise<CandidateRunResult>} CandidateRunner
 */

/** Refuse scoring when the trusted caller has supplied no execution implementation. */
export function requireCandidateRunner(candidateRunner) {
  if (typeof candidateRunner !== 'function') throw new Error('缺少候选执行 runner，真实评分已禁用');
}

/** Check the current candidate tree against the scenario's fixed artifact paths before scoring. */
export function checkArtifacts(sandbox, expectedFiles) {
  const files = new Set(expectedFiles);
  const directories = new Set(['']);
  for (const file of files) {
    const parts = file.split('/');
    for (let depth = 1; depth < parts.length; depth += 1) {
      directories.add(parts.slice(0, depth).join('/'));
    }
  }

  /** Visit only allowed paths, checking each directory before descending into it. */
  function check(path, relative) {
    const label = relative || '候选根';
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry) return `缺少产物路径：${label}`;
    if (entry.isSymbolicLink()) return `产物路径是链接：${label}`;
    if (directories.has(relative)) {
      if (!entry.isDirectory()) return `产物路径必须是普通目录：${label}`;
      for (const child of readdirSync(path)) {
        const failure = check(join(path, child), relative ? `${relative}/${child}` : child);
        if (failure) return failure;
      }
      return null;
    }
    if (!files.has(relative)) return `额外产物路径：${label}`;
    if (!entry.isFile() || entry.size === 0) return `产物必须是普通非空文件：${label}`;
    if (entry.nlink !== 1) return `产物是硬链接：${label}`;
    files.delete(relative);
    return null;
  }

  try {
    const failure = check(sandbox, '') ?? (files.size ? `缺少产物：${[...files].join('、')}` : null);
    return failure ? { passed: false, exitCode: 1, output: failure } : null;
  } catch (error) {
    return { passed: false, exitCode: 1, output: `无法检查产物：${error.code ?? error.name}` };
  }
}

/** Run a single file in a process with its own scratch and fixed Node arguments. */
async function runNodeTest(candidateRunner, cwd, testFile, root) {
  const tempDir = mkdtempSync(join(root, 'tmp-'));
  const readRoots = testFile.startsWith(cwd + sep) ? [cwd] : [cwd, testFile];
  /** @type {CandidateRunSpec} */
  const spec = Object.freeze({
    executable: process.execPath,
    argv: Object.freeze(['--disable-warning=ExperimentalWarning', '--test', '--test-timeout=8000',
      '--test-reporter', reporterSpecifier, testFile]),
    cwd,
    shell: false,
    readRoots: Object.freeze(readRoots),
    writeRoots: Object.freeze([tempDir]),
    tempDir,
    timeoutMs: 120_000,
  });
  const { exitCode, stdout, stderr } = await candidateRunner(spec) ?? {};
  if ((exitCode !== null && (!Number.isSafeInteger(exitCode) || exitCode < 0))
      || typeof stdout !== 'string' || typeof stderr !== 'string') {
    throw new Error('候选执行 runner 返回了无效结果');
  }
  const output = `${stdout}${stderr}`.slice(-2000);
  // Node can report a successful empty file as a globally passed test without a file summary.
  let events;
  try { events = stdout.trim().split(/\r?\n/).map(line => JSON.parse(line)); }
  catch { return { exitCode, output, passed: false, assertionFailed: false }; }
  const summaries = events.filter(event => event?.type === 'test:summary' && event.file === testFile);
  const summary = summaries.length === 1 ? summaries[0] : null;
  const counts = summary?.counts;
  const cases = events.filter(event => event?.file === testFile && event.caseType === 'test' &&
    (event.type === 'test:pass' || event.type === 'test:fail'));
  const complete = counts && Number.isSafeInteger(counts.tests) && counts.tests > 0 &&
    counts.tests === cases.length && counts.skipped === 0 && counts.todo === 0 && counts.cancelled === 0 &&
    cases.every(event => !event.skip && !event.todo);
  const passed = Boolean(complete && summary.success === true && exitCode === 0 &&
    counts.passed === counts.tests && counts.failed === 0 && cases.every(event => event.type === 'test:pass'));
  const failures = cases.filter(event => event.type === 'test:fail');
  const assertionFailed = Boolean(complete && summary.success === false && exitCode === 1 &&
    counts.failed > 0 && counts.passed + counts.failed === counts.tests &&
    failures.length === counts.failed && failures.every(event =>
      event.failureType === 'testCodeFailure' && event.causeCode === 'ERR_ASSERTION'));
  return { exitCode, output, passed, assertionFailed, counts };
}

/**
 * Check trusted behavior and require the candidate's test to pass on the candidate and catch a fixed defect.
 * The defect copy and all grader code are created outside the candidate tree.
 */
export async function runExternalTest({ sandbox, outDir, name, body, candidateRunner, implementation, candidateTest, defect }) {
  requireCandidateRunner(candidateRunner);
  const verifierRoot = resolve(outDir, 'verifier');
  mkdirSync(verifierRoot, { recursive: true });
  const dir = mkdtempSync(join(verifierRoot, `${name}-`));
  const testFile = join(dir, `${name}.test.mjs`);
  writeFileSync(testFile, body, 'utf8');
  const trusted = await runNodeTest(candidateRunner, resolve(sandbox), testFile, dir);
  const checks = { trusted };
  if (!trusted.passed) return { passed: false, exitCode: trusted.exitCode, output: trusted.output, testFile, checks };

  const candidatePath = resolve(sandbox, candidateTest);
  const candidate = await runNodeTest(candidateRunner, resolve(sandbox), candidatePath, dir);
  checks.candidate = candidate;
  if (!candidate.passed) {
    return { passed: false, exitCode: candidate.exitCode, output: `候选测试未完成有效通过\n${candidate.output}`, testFile, checks };
  }

  const defectRoot = join(dir, 'defect');
  const defectImplementation = join(defectRoot, implementation);
  const defectTest = join(defectRoot, candidateTest);
  mkdirSync(dirname(defectImplementation), { recursive: true });
  mkdirSync(dirname(defectTest), { recursive: true });
  writeFileSync(defectImplementation, defect, 'utf8');
  writeFileSync(defectTest, readFileSync(candidatePath));
  const mutated = await runNodeTest(candidateRunner, defectRoot, defectTest, dir);
  checks.seededDefect = mutated;
  return {
    passed: mutated.assertionFailed, exitCode: mutated.assertionFailed ? 0 : mutated.exitCode,
    output: mutated.assertionFailed ? trusted.output : `候选测试未以断言检出预设缺陷\n${mutated.output}`,
    testFile, checks,
  };
}

/** The body of a test that imports one module from the sandbox and asserts on it. */
export function importAssertion({ modulePath, expression, message }) {
  return [
    'import assert from "node:assert/strict";',
    'import { test } from "node:test";',
    `const mod = await import(${JSON.stringify(modulePath)});`,
    `test(${JSON.stringify(message)}, () => {`,
    `  assert.${expression};`,
    '});',
    '',
  ].join('\n');
}
