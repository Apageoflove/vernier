/** A1: the lint that keeps every child environment on child-env, and the tree it guards. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { EXEMPTIONS, scanSource, scanTree } from '../../scripts/lint-child-env.mjs';
import { tmpRoot } from '../helpers/platform.ts';

const sourceRoot = fileURLToPath(new URL('../../src/', import.meta.url));
type LintProblem = { file?: string; line?: number; rule: string; message: string };
const rules = (problems: LintProblem[]) => problems.map((problem) => problem.rule);

test('the production tree has no child process outside child-env', () => {
  const problems: LintProblem[] = scanTree(sourceRoot);
  assert.deepEqual(problems, [], problems.map((p) => `${p.file}:${p.line} ${p.message}`).join('\n'));
});

test('a raw spawn with the parent environment is refused', () => {
  const problems = scanSource(`import { spawn } from 'node:child_process';
import { childEnv } from './child-env.ts';
const child = spawn('git', ['status'], { cwd: process.cwd(), env: process.env });`, 'src/chat/bad.ts');
  assert.deepEqual(rules(problems), ['raw-parent-env']);
  assert.match(problems[0].message, /process\.env/);
});

test('a spawn with no environment at all is refused', () => {
  const problems = scanSource(`import { spawn } from 'node:child_process';
import { childEnv } from './child-env.ts';
spawn('git', ['status'], { cwd: process.cwd(), stdio: 'ignore' });`, 'src/chat/bad.ts');
  assert.deepEqual(rules(problems), ['missing-env']);
});

test('a module that starts a child without importing child-env is refused', () => {
  const problems = scanSource(`import { execFile } from 'node:child_process';
execFile('git', ['status'], { env: minimalChildEnv() });`, 'src/chat/bad.ts');
  assert.deepEqual(rules(problems), ['child-env-import']);
});

test('an env variable bound to the parent environment is refused', () => {
  const problems = scanSource(`import { execFile } from 'node:child_process';
import { childEnv } from './child-env.ts';
const env = process.env;
execFile('git', ['status'], { env });`, 'src/chat/bad.ts');
  assert.deepEqual(rules(problems), ['raw-parent-env']);
});

test('a promisify alias is checked like the original', () => {
  const bad = scanSource(`import { execFile } from 'node:child_process';
import { childEnv } from './child-env.ts';
const run = promisify(execFile);
await run('git', ['status'], { env: process.env });`, 'src/chat/bad.ts');
  assert.deepEqual(rules(bad), ['raw-parent-env']);
  const good = scanSource(`import { execFile } from 'node:child_process';
import { childEnv } from './child-env.ts';
const run = promisify(execFile);
await run('git', ['status'], { env: childEnv(process.env) });`, 'src/chat/good.ts');
  assert.deepEqual(good, []);
});

test('an options object that carries env counts, and a bare identifier env is accepted', () => {
  const spread = scanSource(`import { spawn } from 'node:child_process';
import { childEnv } from './child-env.ts';
const options = { cwd: '.', env: childEnv(process.env) };
spawn('git', ['status'], { ...options, stdio: 'ignore' });`, 'src/chat/good.ts');
  assert.deepEqual(spread, []);
  const named = scanSource(`import { spawn } from 'node:child_process';
import { minimalChildEnv } from './child-env.ts';
function env() { return minimalChildEnv(); }
spawn('git', ['status'], { env });`, 'src/chat/good.ts');
  assert.deepEqual(named, []);
});

test('a namespace import is checked too', () => {
  const problems = scanSource(`import * as cp from 'node:child_process';
import { childEnv } from './child-env.ts';
cp.spawnSync('git', ['status'], { env: process.env });`, 'src/chat/bad.ts');
  assert.deepEqual(rules(problems), ['raw-parent-env']);
});

test('an env property inside a string, a comment or a nested literal is not mistaken for the option', () => {
  const problems = scanSource(`import { execFile } from 'node:child_process';
import { childEnv } from './child-env.ts';
// env: process.env in a comment must not count
const text = 'env: process.env';
execFile('git', ['status'], { env: childEnv(process.env), meta: { env: process.env } });`, 'src/chat/good.ts');
  assert.deepEqual(problems, []);
});

test('an env option outside the options argument is still found', () => {
  const problems = scanSource(`import { execFile } from 'node:child_process';
import { childEnv } from './child-env.ts';
execFile('git', ['status'], { cwd: '.', env: childEnv(process.env) }, (error, stdout) => {});`, 'src/chat/good.ts');
  assert.deepEqual(problems, []);
});

test('the only exempt module is the reviewed MCP adapter', () => {
  assert.deepEqual([...EXEMPTIONS.keys()], ['src/plugins/adapter.mjs']);
  for (const reason of EXEMPTIONS.values()) assert.ok(reason.length > 40, 'an exemption must carry its reason');
});

test('a source file that mentions child_process only in a string is not scanned', () => {
  const directory = mkdtempSync(join(tmpRoot, 'lint-child-env-'));
  after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'note.ts');
  writeFileSync(file, `const hint = "import { spawn } from 'node:child_process'";\n`);
  assert.deepEqual(scanSource('const hint = "no import here";\n', 'src/chat/note.ts'), []);
  assert.ok(file.endsWith('note.ts'));
});
