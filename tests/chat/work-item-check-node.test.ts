/** Verify host-only Node check selection and issuer observations against fixed native inputs. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { tmpRoot } from '../helpers/platform.ts';
import { createWorkItemNodeChecker, workItemNodePlan } from '../../src/chat/work-item-check-node.ts';
import { loadWorkItemCheckPolicy } from '../../src/chat/work-item-check-policy.ts';

test('the host plan accepts only an exact test file in the selected workspace', () => {
  const plan = workItemNodePlan('tests/check.test.ts');
  assert.equal(plan.argv[0], process.execPath);
  assert.equal(plan.argv.at(-1), 'tests/check.test.ts');
  for (const path of ['C:/a.test.ts', '../bad.test.ts', 'tests/../bad.test.mjs', 'tests/a.js', '--eval', '.git/a.test.js']) {
    assert.throws(() => workItemNodePlan(path), /test path/i, path);
  }
});

test('native check grants are limited to the captured image and require observed target-file cases', async t => {
  const runtimeRoot = fs.mkdtempSync(join(tmpRoot, 'work-item-node-check-'));
  t.after(() => fs.rmSync(runtimeRoot, { recursive: true, force: true }));
  const imageRoot = fs.mkdtempSync(join(runtimeRoot, 'fixture-image-'));
  const path = join(imageRoot, 'check.test.mjs');
  fs.writeFileSync(path, 'fixture data');
  const counts = { tests: 1, passed: 1, failed: 0, skipped: 0, todo: 0, cancelled: 0 };
  const summary = { type: 'test:summary', file: path, counts, success: true };
  let stdout = JSON.stringify({ ...summary, file: undefined });
  const checker = createWorkItemNodeChecker({
    executor: join(runtimeRoot, 'fixed-executor.exe'), runtimeRoot,
    run: async request => {
      assert.deepEqual(request.readRoots, [imageRoot]);
      assert.equal(request.cwd, imageRoot);
      assert.equal(request.executable, process.execPath);
      assert.equal(request.argv.at(-1), path);
      assert.notEqual(request.scratch, imageRoot);
      assert.deepEqual(fs.readdirSync(request.scratch), []);
      return { exitCode: 0, stdout, stderr: '' };
    },
  });
  const scope = { projectId: 'p', itemId: 'i', taskId: 't', checkTaskId: 'c', itemRevision: 1 };
  const { argv } = workItemNodePlan('check.test.mjs');
  assert.deepEqual((await checker({ scope, imageRoot, argv })).observation, { kind: 'exit-code' });
  stdout = [summary, { type: 'test:pass', file: path, caseType: 'test' }].map(e => JSON.stringify(e)).join('\n');
  assert.deepEqual((await checker({ scope, imageRoot, argv })).observation, { kind: 'node-test', passed: 1, failed: 0 });
  await assert.rejects(() => checker({ scope, imageRoot, argv: [process.execPath, '-e', 'void 0'] }), /plan/i);
});

test('a host policy binds tests and protection paths to one physical registered project', t => {
  const root = fs.mkdtempSync(join(tmpRoot, 'work-item-check-policy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  const other = join(root, 'other');
  fs.mkdirSync(project);
  fs.mkdirSync(other);
  const file = join(root, 'work-item-check-policy.json');
  fs.writeFileSync(file, JSON.stringify({ projects: [{ root: project, tests: ['tests/local.test.ts'],
    protectionFiles: ['policy.md'], outputDirectories: ['build'] }] }));
  const policy = loadWorkItemCheckPolicy(root);
  assert.deepEqual(policy?.forProject(project)?.protectionFiles, ['policy.md']);
  assert.ok(policy?.forProject(project)?.tests.has('tests/local.test.ts'));
  assert.equal(policy?.forProject(other), null);
  fs.writeFileSync(file, JSON.stringify({ projects: [{ root: project, tests: ['../bad.test.ts'] }] }));
  assert.throws(() => loadWorkItemCheckPolicy(root), /test path/i);
});
