/** Coordinate workspace capabilities, task state, and evidence collected by the host. */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TaskStore, type Task, type TaskEvent, type TaskKind } from '../core/store.ts';
import { canonicalFile, looksLikeSecret, redact, writeText } from '../security/policy.ts';
import { minimalChildEnv } from '../chat/child-env.ts';
import { validateLargeKickoff } from './kickoff.ts';
import { assertHarnessLocation, isInsidePath, samePath } from '../platform.ts';
import { isBrowserCase, isWebFlowFile, runBrowserCase } from './web-evidence.ts';

type Actor = 'executor' | 'verifier' | 'lead';
type CreateTask = { id: string; prompt: string; kind: TaskKind; project: string; files: string[]; cases: string[]; webFlow?: boolean; requireRed?: boolean; inheritRegression?: boolean };
type Binding = { snapshot: string; specHash: string; spec: string; failures: number; lastFailure: string; reworks: number; requireRed: boolean };
/** Which files a read may reach: the approved list, or anything inside the project root. */
export type ReadScope = 'task' | 'project';
export type GrepMatch = { path: string; line: number; text: string };

const sourceFile = /\.(?:[cm]?[jt]sx?|py|rs|go|cs|java|cpp?|html|css|vue|svelte)$/i;
const skippedDirectories = new Set(['node_modules', '.git']);
const maxListEntries = 500;
const maxGrepMatches = 200;
const maxGrepFiles = 20_000;
const maxReadBytes = 1_000_000;
const maxGrepBytes = 50 * 1024 * 1024;
const maxGrepLineLength = 4000;

/** Translate a small glob dialect (*, **, ?, {a,b}) into an anchored expression over a relative path. */
function globPattern(glob: string): RegExp {
  let source = '';
  for (let index = 0; index < glob.length; index++) {
    const char = glob[index];
    if (char === '*' && glob[index + 1] === '*') {
      index++;
      if (glob[index + 1] === '/') { index++; source += '(?:.*/)?'; } else source += '.*';
    } else if (char === '*') source += '[^/]*';
    else if (char === '?') source += '[^/]';
    else if (char === '{') source += '(?:';
    else if (char === '}') source += ')';
    else if (char === ',') source += '|';
    else source += char.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`, 'i');
}

type TestRun = { pass: boolean; passed: number; total: number; skipped: number; exitCode: number; digest: string; output: string };

/** Validate a real directory outside the protected roots before passing it to SQLite or a process. */
export function validateDirectory(path: string): string {
  assertHarnessLocation(path, 'directory');
  const real = realpathSync.native(path);
  assertHarnessLocation(real, 'directory (resolved)');
  if (!lstatSync(real).isDirectory()) throw new Error('directory is not a directory');
  return real;
}

/** Hash the exact bytes behind a file version or command transcript. */
function digest(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Read the final TAP trailer, which Node emits after its test diagnostics. */
function tapCount(output: string, name: string): number {
  return Number([...output.matchAll(new RegExp(`^# ${name} (\\d+)\\r?$`, 'gm'))].at(-1)?.[1] ?? 0);
}

/** Recognize a real Node test assertion failure, including older persisted evidence. */
function isTapAssertionFailure(output: string): boolean {
  return tapCount(output, 'tests') > 0 && tapCount(output, 'fail') > 0 && /failureType: ['"]testCodeFailure['"]/.test(output);
}

/** Run a human-selected Node test in a separate process with read-only project file grants. */
async function runNodeTest(project: string, testPath: string, runtime: string): Promise<TestRun> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = minimalChildEnv({
      HOME: runtime,
      USERPROFILE: runtime,
      APPDATA: runtime,
      LOCALAPPDATA: runtime,
    });
    const child = spawn(process.execPath, [
      '--permission',
      `--allow-fs-read=${project}`,
      '--test-reporter=tap', testPath,
    ], { cwd: project, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let stopped = false;
    const timer = setTimeout(() => { stopped = true; child.kill(); }, 30_000);
    const collect = (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 512_000) { stopped = true; child.kill(); return; }
      chunks.push(chunk);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('close', (code) => {
      clearTimeout(timer);
      const output = redact(Buffer.concat(chunks).toString('utf8'));
      const passed = tapCount(output, 'pass');
      const total = tapCount(output, 'tests');
      const skipped = tapCount(output, 'skipped') + tapCount(output, 'todo') + tapCount(output, 'cancelled');
      const exitCode = stopped ? 124 : code ?? 1;
      resolve({ pass: exitCode === 0 && total > 0 && total === passed && skipped === 0, passed, total, skipped, exitCode, digest: digest(output), output });
    });
  });
}

/** Expose bounded workflow operations for terminal and RPC clients. */
export class Harness {
  readonly runtime: string;
  private readonly store: TaskStore;
  private readonly database: DatabaseSync;
  private readonly busy = new Set<string>();

  /** Open the two local data stores under an already existing runtime directory. */
  constructor(runtime: string) {
    this.runtime = validateDirectory(runtime);
    this.store = new TaskStore(canonicalFile(this.runtime, 'tasks.sqlite', { write: true }));
    this.database = new DatabaseSync(canonicalFile(this.runtime, 'workflow.sqlite', { write: true }));
    this.database.exec(`CREATE TABLE IF NOT EXISTS binding (
      id TEXT PRIMARY KEY, snapshot TEXT NOT NULL DEFAULT '', specHash TEXT NOT NULL DEFAULT '',
      spec TEXT NOT NULL DEFAULT '', failures INTEGER NOT NULL DEFAULT 0, lastFailure TEXT NOT NULL DEFAULT '', reworks INTEGER NOT NULL DEFAULT 0,
      requireRed INTEGER NOT NULL DEFAULT 1
    ); CREATE TABLE IF NOT EXISTS evidence (
      seq INTEGER PRIMARY KEY, task_id TEXT NOT NULL, case_id TEXT NOT NULL, actor TEXT NOT NULL,
      revision INTEGER NOT NULL, digest TEXT NOT NULL, exit_code INTEGER NOT NULL, output TEXT NOT NULL,
      assertion_failed INTEGER NOT NULL DEFAULT 0
    ); CREATE TABLE IF NOT EXISTS pending_mutation (task_id TEXT PRIMARY KEY);`);
    if (!this.database.prepare('PRAGMA table_info(binding)').all().some((column) => column.name === 'spec')) {
      this.database.exec("ALTER TABLE binding ADD COLUMN spec TEXT NOT NULL DEFAULT ''");
    }
    if (!this.database.prepare('PRAGMA table_info(binding)').all().some((column) => column.name === 'requireRed')) {
      this.database.exec('ALTER TABLE binding ADD COLUMN requireRed INTEGER NOT NULL DEFAULT 1');
    }
    if (!this.database.prepare('PRAGMA table_info(evidence)').all().some((column) => column.name === 'assertion_failed')) {
      this.database.exec('ALTER TABLE evidence ADD COLUMN assertion_failed INTEGER NOT NULL DEFAULT 0');
    }
    for (const row of this.database.prepare('SELECT task_id FROM pending_mutation').all()) {
      const id = String(row.task_id);
      if (['running', 'unverified'].includes(this.store.get(id).status)) {
        this.store.transition(id, { type: 'interrupt', effect: 'uncertain' });
      }
      this.database.prepare('DELETE FROM pending_mutation WHERE task_id=?').run(id);
    }
  }

  /** Record the human-approved workspace, target file list, and named test files. */
  create(input: CreateTask): Task {
    const project = validateDirectory(input.project);
    if (samePath(validateDirectory(this.runtime), project)) throw new Error('workspace and runtime must be separate');
    if (!['read', 'small', 'large'].includes(input.kind)) throw new Error('unknown task kind');
    const inherited = input.kind === 'read' || input.inheritRegression !== true ? [] : this.store.list()
      .filter((task) => task.kind !== 'read' && samePath(task.scope[0], project))
      .flatMap((task) => task.regression)
      .filter((file) => { try { return lstatSync(canonicalFile(project, file)).isFile(); } catch { return false; } });
    const declaredCases = [...new Set([...inherited, ...input.cases])];
    if (input.files.length + declaredCases.length > 256) throw new Error('task scope exceeds 256 file entries');
    const files = input.files.map((file) => canonicalFile(project, file, { write: true }));
    const cases = declaredCases.map((file) => {
      const path = canonicalFile(project, file);
      if ((!/\.test\.(?:mjs|cjs|js|ts)$/i.test(path) && !isBrowserCase(path)) || !lstatSync(path).isFile()) {
        throw new Error('test case must name an existing Node test file or Playwright browser case');
      }
      return relative(project, path).split(sep).join('/');
    });
    if (input.kind !== 'read' && (input.webFlow || files.some((file) => isWebFlowFile(file) || /\.(?:html|css|jsx|tsx|vue|svelte)$/i.test(file))) &&
        !cases.some(isBrowserCase)) throw new Error('web flow changes require a declared browser test case');
    if (files.some((file) => cases.some((item) => samePath(canonicalFile(project, item), file)))) {
      throw new Error('test evidence sources must be outside the model write scope');
    }
    const requireRed = input.requireRed ?? files.some((file) => sourceFile.test(file));
    const task = this.store.create({ id: input.id, kind: input.kind, prompt: redact(input.prompt), scope: [project, ...files], regression: [...new Set(cases)] });
    this.status(task.id);
    this.database.prepare('UPDATE binding SET requireRed=? WHERE id=?').run(Number(requireRed), task.id);
    return task;
  }

  /** Bind the work specification to its content and the recorded task scope. */
  kickoff(id: string, spec: string): string {
    const task = this.status(id);
    if (task.status !== 'ready' || !spec.trim()) throw new Error('kickoff requires a ready task and a specification');
    const checked = task.kind === 'large' ? validateLargeKickoff(spec, task.regression) : redact(spec);
    const specHash = digest(JSON.stringify([id, task.scope, task.regression, checked]));
    this.store.transition(id, { type: 'kickoff', specHash });
    this.database.prepare('UPDATE binding SET specHash = ?, spec = ? WHERE id = ?').run(specHash, checked, id);
    return specHash;
  }

  /** Return the exact validated text associated with the approval fingerprint. */
  kickoffSpec(id: string): { specHash: string; spec: string } {
    const { specHash, spec } = this.binding(id);
    return { specHash, spec };
  }

  /** Accept only the exact kickoff fingerprint previously shown to the operator. */
  approve(id: string, specHash: string): Task {
    if (this.binding(id).specHash !== specHash || !/^[a-f0-9]{64}$/.test(specHash)) throw new Error('kickoff spec hash does not match');
    return this.store.transition(id, { type: 'approveKickoff', specHash });
  }

  /** Open execution with a hashed snapshot of the allowed inputs. */
  start(id: string): Task {
    let task = this.status(id);
    if (this.binding(id).snapshot) throw new Error('task is already started');
    if (task.kind !== 'large' && task.status === 'ready') {
      this.kickoff(id, task.prompt);
      task = this.status(id);
    }
    const snapshot = this.snapshot(task);
    const started = this.store.transition(id, { type: 'start', revision: task.version });
    this.database.prepare('UPDATE binding SET snapshot = ? WHERE id = ?').run(snapshot, id);
    return started;
  }

  /** Return typed state after initializing the host-only bookkeeping row if needed. */
  status(id: string): Task {
    const task = this.store.get(id);
    this.database.prepare('INSERT OR IGNORE INTO binding (id) VALUES (?)').run(id);
    return task;
  }

  /** Require a started snapshot before exposing write capabilities to a model. */
  assertStarted(id: string): void { this.assertRunning(this.status(id)); }

  /** Show recorded task events without providing an event injection endpoint. */
  events(id: string) { return this.store.events(id); }

  /** Show checked evidence from the recorded revision and identify a changed working snapshot. */
  receipt(id: string) {
    const task = this.status(id);
    const snapshot = this.binding(id).snapshot;
    const changed = !!snapshot && snapshot !== this.snapshot(task);
    const checks = this.store.events(id).filter(
      (event): event is Extract<TaskEvent, { type: 'test' }> => event.type === 'test' && event.revision === task.version,
    );
    return {
      id, status: changed ? 'unverified' : task.status, recordedStatus: task.status,
      revision: task.version, snapshot, changed, expectedCases: task.regression,
      checks, verification: task.kind === 'read' ? 'recorded source review' : task.regression.some(isBrowserCase)
        ? 'independent Node TAP and Playwright Test processes' : 'independent Node TAP processes',
    };
  }

  /** Read a file for the model, returning raw text so code survives intact, with its overwrite fingerprint. */
  read(id: string, file: string, scope?: ReadScope): { path: string; text: string; hash: string } {
    const task = this.status(id);
    const path = this.readScope(task, scope) === 'project' ? this.projectFile(task, file) : this.allowedFile(task, file);
    if (lstatSync(path).size > maxReadBytes) throw new Error('scoped file is too large');
    const bytes = readFileSync(path);
    return { path, text: bytes.toString('utf8'), hash: digest(bytes) };
  }

  /** List one project directory, marking folders with a trailing slash. */
  listDir(id: string, directory = '.', scope?: ReadScope): { path: string; entries: string[]; truncated: boolean } {
    const task = this.status(id);
    if (this.readScope(task, scope) !== 'project') throw new Error('file is outside task scope');
    const path = this.projectFile(task, directory);
    if (!lstatSync(path).isDirectory()) throw new Error('list_dir requires a directory');
    const entries = readdirSync(path, { withFileTypes: true })
      .filter((entry) => !skippedDirectories.has(entry.name) && (entry.isDirectory() || entry.isFile()))
      .map((entry) => entry.isDirectory() ? `${entry.name}/` : entry.name)
      .sort((left, right) => left.localeCompare(right));
    return { path: this.relativePath(task, path) || '.', entries: entries.slice(0, maxListEntries), truncated: entries.length > maxListEntries };
  }

  /** Search project text files line by line with bounded file, byte, line-length, and match counts. */
  async grep(id: string, input: { pattern: string; path?: string; glob?: string }, scope?: ReadScope): Promise<{ matches: GrepMatch[]; truncated: boolean }> {
    const task = this.status(id);
    if (this.readScope(task, scope) !== 'project') throw new Error('file is outside task scope');
    if (typeof input.pattern !== 'string' || !input.pattern || input.pattern.length > 500) throw new Error('grep pattern must be 1-500 characters');
    // The search runs in the workbench process, so patterns prone to catastrophic backtracking are refused up front.
    if (/\([^)]*(?:[+*]|\{\d)[^)]*\)\s*(?:[+*]|\{\d)/.test(input.pattern)) throw new Error('grep pattern must not contain nested quantifiers');
    if (/\\(?:[1-9]|k<)/.test(input.pattern)) throw new Error('grep pattern must not contain backreferences');
    let expression: RegExp;
    try { expression = new RegExp(input.pattern); } catch { throw new Error('grep pattern is not a valid regular expression'); }
    const filter = input.glob ? globPattern(input.glob) : undefined;
    const start = this.projectFile(task, input.path ?? '.');
    const matches: GrepMatch[] = [];
    const pending = [start];
    let scanned = 0;
    let visited = 0;
    let bytesScanned = 0;
    let bytesExhausted = false;
    while (pending.length && matches.length < maxGrepMatches && scanned < maxGrepFiles && !bytesExhausted) {
      if (++visited % 50 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
      const current = pending.pop()!;
      const meta = await lstat(current);
      if (meta.isDirectory()) {
        if (current.toLowerCase().startsWith(this.runtime.toLowerCase())) continue;
        for (const entry of (await readdir(current, { withFileTypes: true })).reverse()) {
          if (entry.isDirectory() && !skippedDirectories.has(entry.name)) pending.push(join(current, entry.name));
          else if (entry.isFile()) pending.push(join(current, entry.name));
        }
        continue;
      }
      if (!meta.isFile() || meta.size > maxReadBytes) continue;
      const relativeName = this.relativePath(task, current);
      if (filter && !filter.test(relativeName) && !filter.test(relativeName.split('/').at(-1) ?? '')) continue;
      if (bytesScanned + meta.size > maxGrepBytes) { bytesExhausted = true; break; }
      bytesScanned += meta.size;
      scanned++;
      const bytes = await readFile(current);
      if (bytes.includes(0)) continue;
      const lines = bytes.toString('utf8').split(/\r?\n/);
      for (let index = 0; index < lines.length && matches.length < maxGrepMatches; index++) {
        if (expression.test(lines[index].slice(0, maxGrepLineLength))) matches.push({ path: relativeName, line: index + 1, text: lines[index].slice(0, 300) });
      }
    }
    return { matches, truncated: matches.length >= maxGrepMatches || scanned >= maxGrepFiles || bytesExhausted };
  }

  /** Apply a version-bound edit only during an open task and update the evidence revision. */
  async edit(id: string, file: string, text: string, expectedHash: string | null): Promise<void> {
    const task = this.status(id);
    if (task.kind === 'read') throw new Error('read task cannot edit');
    this.assertRunning(task);
    const target = this.allowedFile(task, file);
    if (Buffer.byteLength(text, 'utf8') > maxReadBytes || looksLikeSecret(text)) throw new Error('unsafe edit content');
    if (this.binding(id).requireRed && sourceFile.test(target) && !this.hasFailingTest(id)) {
      throw new Error('run a failing test for the proposed behavior before editing source');
    }
    await this.exclusive(id, async () => {
      if (expectedHash === null ? existsSync(target) : !existsSync(target) || this.read(id, file).hash !== expectedHash) {
        throw new Error('file does not match the proposed edit fingerprint');
      }
      this.database.prepare('INSERT INTO pending_mutation (task_id) VALUES (?)').run(id);
      try {
        await writeText(task.scope[0], target, text, expectedHash);
        this.refresh(this.status(id));
        this.database.prepare('DELETE FROM pending_mutation WHERE task_id=?').run(id);
      } catch (error) {
        this.store.transition(id, { type: 'interrupt', effect: 'uncertain' });
        throw error;
      }
    });
  }

  /** Collect a real test process result and register green evidence only for unchanged inputs. */
  async runCase(id: string, caseId: string, actor: Actor): Promise<TestRun> {
    if (!['executor', 'verifier', 'lead'].includes(actor)) throw new Error('unknown evidence actor');
    const task = this.status(id);
    this.assertRunning(task);
    if (!task.regression.includes(caseId)) throw new Error('test case is outside task scope');
    const { failures, reworks } = this.binding(id);
    if (failures >= 2 || (reworks >= 3 && failures > 0)) throw new Error('task paused for a human diagnosis');
    return this.exclusive(id, async () => {
      const before = this.refresh(this.status(id));
      const beforeHash = this.binding(id).snapshot;
      const project = before.scope[0];
      const testPath = canonicalFile(project, caseId);
      const browser = isBrowserCase(testPath);
      const result = browser ? await runBrowserCase(project, testPath, this.runtime) : await runNodeTest(project, testPath, this.runtime);
      const failedAssertion = browser ? 'failedAssertions' in result && result.failedAssertions === true : isTapAssertionFailure(result.output);
      this.database.prepare('INSERT INTO evidence (task_id,case_id,actor,revision,digest,exit_code,output,assertion_failed) VALUES (?,?,?,?,?,?,?,?)')
        .run(id, caseId, actor, before.version, result.digest, result.exitCode, result.output, Number(failedAssertion));
      if (beforeHash !== this.snapshot(before)) {
        this.refresh(this.status(id));
        throw new Error('project inputs changed during the test');
      }
      if (result.pass) {
        this.store.transition(id, { type: 'test', caseId, actor, revision: before.version, exitCode: result.exitCode, passed: result.passed, total: result.total, skipped: result.skipped, digest: result.digest });
        this.database.prepare("UPDATE binding SET failures=0,lastFailure='' WHERE id=?").run(id);
      } else {
        const summary = result.output.split(/\r?\n/).filter((line) => /^(not ok|\s*(error:|code:))/.test(line)).join('\n');
        const failure = digest([caseId, result.exitCode, summary].join('\n'));
        this.database.prepare('UPDATE binding SET failures=CASE WHEN lastFailure=? THEN failures+1 ELSE 1 END,lastFailure=? WHERE id=?').run(failure, failure, id);
      }
      return result;
    });
  }

  /** Record a reviewed read-only outcome before applying the same finish gate. */
  acceptRead(id: string, note: string): Task {
    const task = this.status(id);
    if (task.kind !== 'read' || !note.trim()) throw new Error('a reviewed read task and evidence are required');
    this.assertRunning(task);
    return this.store.transition(id, { type: 'test', caseId: 'read-review', revision: task.version, actor: 'lead', exitCode: 0, passed: 1, total: 1, skipped: 0, digest: digest(redact(note)) });
  }

  /** Recheck the actual filesystem before committing the formal completion status. */
  finish(id: string): Task {
    if (this.busy.has(id)) throw new Error('task has an active operation');
    const task = this.status(id);
    if (task.status === 'finished') return task;
    this.assertRunning(task);
    this.refresh(task);
    return this.store.transition(id, { type: 'finish' });
  }

  /** Explicitly record a suspension or a human's decision after checking an uncertain effect. */
  recover(id: string, action: 'interrupt' | 'reconcile'): Task {
    if (this.busy.has(id)) throw new Error('task has an active operation');
    if (action === 'interrupt') return this.store.transition(id, { type: 'interrupt', effect: 'uncertain' });
    if (action !== 'reconcile') throw new Error('unsupported recovery action');
    const task = this.status(id);
    const reconciled = task.status === 'paused' ? this.refresh(this.store.transition(id, { type: 'reconcile' })) : task;
    this.database.prepare('DELETE FROM pending_mutation WHERE task_id=?').run(id);
    this.database.prepare("UPDATE binding SET failures=0,lastFailure='',reworks=0 WHERE id=?").run(id);
    return reconciled;
  }

  /** Close both SQLite connections. */
  close(): void { this.database.close(); this.store.close(); }

  /** Read the bookkeeping row for a previously opened task. */
  private binding(id: string): Binding {
    this.status(id);
    const row = this.database.prepare('SELECT * FROM binding WHERE id=?').get(id);
    if (!row) throw new Error('task has no workspace binding');
    return { snapshot: String(row.snapshot), specHash: String(row.specHash), spec: String(row.spec), lastFailure: String(row.lastFailure), failures: Number(row.failures), reworks: Number(row.reworks), requireRed: Number(row.requireRed) !== 0 };
  }

  /** Require a real failed assertion from a declared executor check, never a missing runner. */
  private hasFailingTest(id: string): boolean {
    const rows = this.database.prepare("SELECT output,assertion_failed FROM evidence WHERE task_id=? AND actor='executor' AND exit_code<>0").all(id);
    return rows.some(({ output, assertion_failed }) => assertion_failed === 1 || (typeof output === 'string' && isTapAssertionFailure(output)));
  }

  /** Identify the approved file capabilities again for each use. */
  private allowedFile(task: Task, file: string): string {
    const path = canonicalFile(task.scope[0], file);
    if (!task.scope.slice(1).some((candidate) => samePath(candidate, path))) throw new Error('file is outside task scope');
    return path;
  }

  /** Read tasks may browse the whole project by default; other tasks need an explicit project-wide grant. */
  private readScope(task: Task, scope: ReadScope | undefined): ReadScope {
    return scope ?? (task.kind === 'read' ? 'project' : 'task');
  }

  /** Resolve any path inside the project root while keeping the host runtime out of reach. */
  private projectFile(task: Task, file: string): string {
    const path = canonicalFile(task.scope[0], file);
    if (isInsidePath(this.runtime, path)) throw new Error('path is outside the authorized root');
    if (relative(task.scope[0], path).split(sep).some((segment) => segment.toLowerCase() === '.git')) throw new Error('paths inside .git are not readable');
    if (!existsSync(path)) throw new Error(`file does not exist: ${file}`);
    return path;
  }

  /** Show a project path with forward slashes for model and operator output. */
  private relativePath(task: Task, path: string): string {
    return relative(task.scope[0], path).split(sep).join('/');
  }

  /** Form the stable union of all declared evidence and modification inputs. */
  private inputs(task: Task): string[] {
    return [...new Set([...task.scope.slice(1), ...task.regression.map((file) => canonicalFile(task.scope[0], file))])].sort();
  }

  /** Hash allowlisted inputs, including files that do not exist yet. */
  private snapshot(task: Task): string {
    return digest(JSON.stringify(this.inputs(task).map((file) => {
      const path = canonicalFile(task.scope[0], file);
      if (!existsSync(path)) return [path, null];
      const meta = lstatSync(path);
      if (!meta.isFile() || meta.size > 25_000_000) throw new Error('unsupported evidence input');
      return [path, digest(readFileSync(path))];
    })));
  }

  /** Make prior evidence inapplicable to changed inputs and persist the new fingerprint. */
  private refresh(task: Task): Task {
    const snapshot = this.snapshot(task);
    if (snapshot === this.binding(task.id).snapshot) return task;
    const revised = task.kind === 'read' ? task : this.store.transition(task.id, { type: 'revise', revision: task.version + 1 });
    this.database.prepare("UPDATE binding SET snapshot=?,reworks=reworks+CASE WHEN failures>0 THEN 1 ELSE 0 END,failures=0,lastFailure='' WHERE id=?").run(snapshot, task.id);
    return revised;
  }

  /** Require the approved execution state, including a previously opened snapshot. */
  private assertRunning(task: Task): void {
    if (!['running', 'unverified'].includes(task.status) || !this.binding(task.id).snapshot) throw new Error('task has not started or is paused');
  }

  /** Avoid concurrent writes and test runs in the same live host. */
  private async exclusive<T>(id: string, operation: () => Promise<T>): Promise<T> {
    if (this.busy.has(id)) throw new Error('task has an active operation');
    this.busy.add(id);
    try { return await operation(); } finally { this.busy.delete(id); }
  }
}
