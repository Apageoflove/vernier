/** Exercise task approval, real test evidence, and input restrictions through the public host. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Harness } from '../../src/host/workflow.ts';
import { isWindows, tmpRoot } from '../helpers/platform.ts';

/** Put every fixture under the project-owned E: scratch tree. */
function fixture() {
  const base = mkdtempSync(`${tmpRoot}/harness-host-`);
  const project = join(base, 'project');
  const runtime = join(base, 'runtime');
  mkdirSync(project);
  mkdirSync(runtime);
  writeFileSync(join(project, 'feature.mjs'), 'export const value = 0;');
  writeFileSync(join(project, 'check.test.mjs'), `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { value } from './feature.mjs';
test('feature', () => assert.equal(value, 1));`);
  return { project, runtime };
}

test('requires a matching human kickoff approval and gathers genuine green checks for the final version', async () => {
  const { project, runtime } = fixture();
  const host = new Harness(runtime);
  try {
    host.create({ id: 'large', prompt: '修复样例', kind: 'large', project, files: ['feature.mjs'], cases: ['check.test.mjs'] });
    assert.throws(() => host.start('large'), /kickoff|approval/i);
    const spec = host.kickoff('large', '目标：修复样例\n范围：feature.mjs\n验证：check.test.mjs\n风险：低\n回滚：还原该文件');
    assert.throws(() => host.approve('large', '0'.repeat(64)), /hash|spec/i);
    host.approve('large', spec);
    host.start('large');

    const prior = host.read('large', 'feature.mjs');
    await assert.rejects(() => host.edit('large', 'feature.mjs', 'export const value = 1;', prior.hash), /failing test/i);

    const red = await host.runCase('large', 'check.test.mjs', 'executor');
    assert.equal(red.pass, false);
    assert.equal(red.total, 1);
    assert.equal(host.finish('large').status, 'unverified');

    const original = host.read('large', 'feature.mjs');
    await host.edit('large', 'feature.mjs', 'export const value = 1;', original.hash);
    assert.equal((await host.runCase('large', 'check.test.mjs', 'verifier')).pass, true);
    assert.equal(host.finish('large').status, 'unverified');
    assert.equal((await host.runCase('large', 'check.test.mjs', 'lead')).pass, true);
    assert.equal(host.finish('large').status, 'finished');
    const receipt = host.receipt('large');
    assert.equal(receipt.status, 'finished');
    assert.deepEqual(receipt.checks.map((item) => item.actor), ['verifier', 'lead']);
    assert.equal(receipt.checks.every((item) => item.revision === receipt.revision && /^[a-f0-9]{64}$/.test(item.digest)), true);
  } finally {
    host.close();
  }
});

test('rejects traversal, tools outside the allowed file list, and workspace edits on read tasks', async () => {
  const { project, runtime } = fixture();
  const host = new Harness(runtime);
  try {
    assert.throws(() => host.create({ id: 'bad', prompt: 'test', kind: 'small', project, files: ['../escape.mjs'], cases: [] }));
    host.create({ id: 'read', prompt: 'inspect', kind: 'read', project, files: ['feature.mjs'], cases: [] });
    assert.throws(() => host.read('read', '../outside.mjs'), /outside/i);
    host.create({ id: 'small', prompt: 'fix', kind: 'small', project, files: ['feature.mjs'], cases: [] });
    assert.throws(() => host.read('small', 'check.test.mjs'), /scope/i);
    await assert.rejects(() => host.edit('read', 'feature.mjs', 'new content', null), /read|scope/i);
    assert.throws(() => host.create({ id: 'cmd', prompt: 'inspect', kind: 'small', project, files: [], cases: ['cmd.exe'] }), /test|case/i);
  } finally {
    host.close();
  }
});

test('large kickoff stores the validated specification and rejects an underspecified plan', () => {
  const { project, runtime } = fixture();
  const host = new Harness(runtime);
  const spec = '目标：修复样例\n范围：feature.mjs\n验证：check.test.mjs\n风险：低\n回滚：还原该文件';
  try {
    host.create({ id: 'plan', prompt: '修复样例', kind: 'large', project, files: ['feature.mjs'], cases: ['check.test.mjs'] });
    assert.throws(() => host.kickoff('plan', '先写代码'), /kickoff section/i);
    const hash = host.kickoff('plan', spec);
    assert.deepEqual(host.kickoffSpec('plan'), { specHash: hash, spec });
  } finally { host.close(); }
  const reopened = new Harness(runtime);
  try { assert.equal(reopened.kickoffSpec('plan').spec, spec); } finally { reopened.close(); }
});

test('a web flow requires a declared browser case before entering the workflow', () => {
  const { project, runtime } = fixture();
  writeFileSync(join(project, 'site.html'), '<p>old</p>');
  writeFileSync(join(project, 'click.e2e.spec.ts'), '// trusted browser-test source');
  const host = new Harness(runtime);
  try {
    const input = { id: 'web', prompt: 'change the button', kind: 'small' as const, project, files: ['site.html'], cases: ['check.test.mjs'] };
    assert.throws(() => host.create(input), /browser.*case/i);
    const task = host.create({ ...input, cases: ['click.e2e.spec.ts'] });
    assert.deepEqual(task.regression, ['click.e2e.spec.ts']);
  } finally { host.close(); }
});

test('out-of-band file changes invalidate the snapshot and a reopened host retains status', async () => {
  const { project, runtime } = fixture();
  let host: Harness | undefined = new Harness(runtime);
  try {
    host.create({ id: 'task', prompt: 'fix', kind: 'small', project, files: ['feature.mjs'], cases: ['check.test.mjs'] });
    host.start('task');
    writeFileSync(join(project, 'feature.mjs'), 'export const value = 1;');
    await host.runCase('task', 'check.test.mjs', 'verifier');
    await host.runCase('task', 'check.test.mjs', 'lead');
    writeFileSync(join(project, 'feature.mjs'), 'export const value = 2;');
    const active = host;
    assert.throws(() => active.start('task'), /already started/i);
    assert.equal(host.finish('task').status, 'unverified');
    host.close();
    host = undefined;
    host = new Harness(runtime);
    assert.equal(host.status('task').status, 'unverified');
  } finally {
    host?.close();
  }
});

test('a previously started edit is reconciled after restart without replay', () => {
  const { project, runtime } = fixture();
  let host: Harness | undefined = new Harness(runtime);
  try {
    host.create({ id: 'task', prompt: 'fix', kind: 'small', project, files: ['feature.mjs'], cases: ['check.test.mjs'] });
    host.start('task');
    host.close();
    host = undefined;

    const journal = new DatabaseSync(join(runtime, 'workflow.sqlite'));
    journal.prepare('INSERT INTO pending_mutation (task_id) VALUES (?)').run('task');
    journal.close();
    host = new Harness(runtime);
    assert.equal(host.status('task').status, 'paused');
    const reopened = host;
    assert.throws(() => reopened.finish('task'), /paused|started/i);
    assert.equal(host.recover('task', 'reconcile').status, 'running');
    assert.match(host.read('task', 'feature.mjs').text, /value = 0/);
  } finally {
    host?.close();
  }
});

test('new engineering tasks inherit the workspace regression cases across sessions', () => {
  const { project, runtime } = fixture();
  let host: Harness | undefined = new Harness(runtime);
  try {
    host.create({ id: 'first', prompt: 'First repair', kind: 'small', project, files: ['feature.mjs'], cases: ['check.test.mjs'] });
    host.close();
    host = undefined;
    host = new Harness(runtime);
    const second = host.create({ id: 'second', prompt: 'Next repair', kind: 'small', project, files: ['feature.mjs'], cases: [], inheritRegression: true });
    assert.deepEqual(second.regression, ['check.test.mjs']);
    assert.deepEqual(host.create({ id: 'third', prompt: 'Independent', kind: 'small', project, files: ['feature.mjs'], cases: [] }).regression, []);
    const reopened = host;
    assert.throws(() => reopened.create({ id: 'overwrite-test', prompt: 'Change case', kind: 'small', project, files: ['check.test.mjs'], cases: [], inheritRegression: true }), /test evidence sources/i);
    rmSync(join(project, 'check.test.mjs'));
    assert.deepEqual(host.create({ id: 'fourth', prompt: 'After removal', kind: 'small', project, files: ['feature.mjs'], cases: [], inheritRegression: true }).regression, []);
  } finally {
    host?.close();
  }
});

test('the model reads raw code and edits keep credential-like identifiers intact', async () => {
  const { project, runtime } = fixture();
  const code = 'const token = getToken();\npassword: string = input.password;\n';
  writeFileSync(join(project, 'notes.txt'), code);
  const host = new Harness(runtime);
  try {
    host.create({ id: 'raw', prompt: 'edit notes', kind: 'small', project, files: ['notes.txt'], cases: ['check.test.mjs'] });
    host.start('raw');
    const read = host.read('raw', 'notes.txt');
    assert.equal(read.text, code);
    const next = code + 'secret = process.env.SECRET;\n';
    await host.edit('raw', 'notes.txt', next, read.hash);
    assert.equal(readFileSync(join(project, 'notes.txt'), 'utf8'), next);
    await assert.rejects(() => host.edit('raw', 'notes.txt', 'key = "sk-' + 'x'.repeat(30) + '"', host.read('raw', 'notes.txt').hash), /unsafe edit content/);
  } finally { host.close(); }
});

test('project reads refuse .git paths', () => {
  const { project, runtime } = fixture();
  mkdirSync(join(project, '.git'));
  writeFileSync(join(project, '.git', 'config'), '[remote]');
  const host = new Harness(runtime);
  try {
    host.create({ id: 'gitread', prompt: 'inspect', kind: 'read', project, files: [], cases: [] });
    assert.throws(() => host.read('gitread', '.git/config'), /\.git/);
    // Windows paths are case-insensitive, so .GIT names the same directory there.
    if (isWindows) assert.throws(() => host.read('gitread', '.GIT\\config'), /\.git/);
    assert.throws(() => host.listDir('gitread', '.git'), /\.git/);
  } finally { host.close(); }
});

test('grep rejects catastrophic patterns and yields to the event loop while walking', async () => {
  const { project, runtime } = fixture();
  mkdirSync(join(project, 'many'));
  for (let index = 0; index < 120; index++) writeFileSync(join(project, 'many', `f${index}.txt`), 'needle\n');
  writeFileSync(join(project, 'long.txt'), 'x'.repeat(5000) + 'needle\n');
  const host = new Harness(runtime);
  try {
    host.create({ id: 'redos', prompt: 'inspect', kind: 'read', project, files: [], cases: [] });
    for (const pattern of ['(a+)+$', '(a*)*b', '(?:a+|b)+', '(\\w+\\s?)*$', '(a)\\1', '(?<x>a)\\k<x>']) {
      await assert.rejects(async () => host.grep('redos', { pattern }), /nested quantifier|backreference/i, pattern);
    }
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 0);
    const pending = host.grep('redos', { pattern: 'needle' });
    assert.ok(pending instanceof Promise);
    const found = await pending;
    clearInterval(timer);
    assert.ok(ticks > 0, 'grep must yield to the event loop');
    assert.equal(found.matches.filter((match) => match.path.startsWith('many/')).length, 120);
    assert.equal(found.matches.some((match) => match.path === 'long.txt'), false);
  } finally { host.close(); }
});

test('read tasks browse the whole project through read, list_dir and grep but never leave the root', async () => {
  const { project, runtime } = fixture();
  mkdirSync(join(project, 'src'));
  mkdirSync(join(project, 'node_modules'));
  writeFileSync(join(project, 'src', 'deep.mjs'), 'export const marker = "needle";\n');
  writeFileSync(join(project, 'node_modules', 'dep.mjs'), 'needle');
  const host = new Harness(runtime);
  try {
    host.create({ id: 'browse', prompt: 'inspect', kind: 'read', project, files: [], cases: [] });
    assert.match(host.read('browse', 'src/deep.mjs').text, /needle/);
    const listing = host.listDir('browse', '.');
    assert.deepEqual(listing.entries.filter((entry) => entry.startsWith('src')), ['src/']);
    assert.equal(listing.entries.includes('node_modules/'), false);
    const found = await host.grep('browse', { pattern: 'needle' });
    assert.deepEqual(found.matches.map((match) => match.path), ['src/deep.mjs']);
    assert.deepEqual((await host.grep('browse', { pattern: 'needle', glob: '*.txt' })).matches, []);
    assert.throws(() => host.listDir('browse', '..'), /outside/i);
    await assert.rejects(async () => host.grep('browse', { pattern: 'x', path: '../' }), /outside/i);
    host.create({ id: 'fix', prompt: 'fix', kind: 'small', project, files: ['feature.mjs'], cases: [] });
    assert.match(host.read('fix', 'src/deep.mjs', 'project').text, /needle/);
  } finally { host.close(); }
});

test('requireRed=false lets a source edit proceed without a failing baseline and survives reopen', async () => {
  const { project, runtime } = fixture();
  let host: Harness | undefined = new Harness(runtime);
  try {
    host.create({ id: 'green', prompt: 'fix', kind: 'small', project, files: ['feature.mjs'], cases: ['check.test.mjs'], requireRed: false });
    host.close(); host = undefined; host = new Harness(runtime);
    host.start('green');
    const read = host.read('green', 'feature.mjs');
    await host.edit('green', 'feature.mjs', 'export const value = 1;', read.hash);
    host.create({ id: 'strict', prompt: 'fix', kind: 'small', project, files: ['feature.mjs'], cases: ['check.test.mjs'] });
    host.start('strict');
    await assert.rejects(() => host!.edit('strict', 'feature.mjs', 'export const value = 2;', host!.read('strict', 'feature.mjs').hash), /failing test/i);
  } finally { host?.close(); }
});

test('the test process may read unlisted project files', async () => {
  const { project, runtime } = fixture();
  writeFileSync(join(project, 'data.json'), '{"value":1}');
  writeFileSync(join(project, 'data.test.mjs'), `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
test('data', () => assert.equal(JSON.parse(readFileSync(new URL('./data.json', import.meta.url), 'utf8')).value, 1));`);
  const host = new Harness(runtime);
  try {
    host.create({ id: 'perm', prompt: 'check', kind: 'small', project, files: ['feature.mjs'], cases: ['data.test.mjs'] });
    host.start('perm');
    const run = await host.runCase('perm', 'data.test.mjs', 'verifier');
    assert.equal(run.pass, true, run.output);
  } finally { host.close(); }
});
