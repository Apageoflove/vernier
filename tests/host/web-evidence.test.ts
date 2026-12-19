import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { isWindows, tmpRoot } from '../helpers/platform.ts';
import { dataRoot, findPlaywrightRoot } from '../../src/platform.ts';
import {
  isBrowserCase,
  isWebFlowFile,
  runBrowserCase,
} from '../../src/host/web-evidence.ts';

/** Create an isolated E: project and runtime for deterministic browser evidence tests. */
function fixture() {
  const root = realpathSync.native(tmpRoot);
  const base = mkdtempSync(join(root, 'harness-web-evidence-'));
  const project = join(base, 'project');
  const runtime = join(base, 'runtime');
  mkdirSync(project);
  mkdirSync(runtime);
  return { base, project, runtime };
}

const playwrightRoot = findPlaywrightRoot();
const noPlaywright = playwrightRoot ? false : '未找到 Playwright（设置 HARNESS_PLAYWRIGHT_ROOT）';
const testImport = playwrightRoot
  ? `import { test } from '${pathToFileURL(join(playwrightRoot, 'playwright/node_modules/@playwright/test/index.mjs')).href}';\n`
  : '';

test('classifies only dedicated browser and web-flow filenames', () => {
  assert.equal(isBrowserCase('checkout.e2e.spec.ts'), true);
  assert.equal(isBrowserCase('E:\\site\\login.browser.test.ts'), true);
  assert.equal(isBrowserCase('E:/site/login.web.spec.tsx'), true);
  assert.equal(isBrowserCase('E:/site/login.spec.ts'), false);
  assert.equal(isBrowserCase('login.e2e.spec.md'), false);
  assert.equal(isWebFlowFile('checkout.e2e.spec.ts'), true);
  assert.equal(isWebFlowFile('checkout.web.flow.ts'), true);
  assert.equal(isWebFlowFile('page.html'), true);
  assert.equal(isWebFlowFile('style.css'), true);
  assert.equal(isWebFlowFile('component.jsx'), true);
  assert.equal(isWebFlowFile('component.tsx'), true);
  assert.equal(isWebFlowFile('view.vue'), true);
  assert.equal(isWebFlowFile('view.svelte'), true);
  assert.equal(isWebFlowFile('src/checkout.ts'), false);
});

test('rejects browser cases and runtime roots outside authorized paths', async () => {
  const { project, runtime } = fixture();
  try {
    await assert.rejects(
      () => runBrowserCase(join(runtime, 'not-project'), join(project, 'checkout.e2e.spec.ts'), runtime),
      /project directory must exist/,
    );
    await assert.rejects(
      () => runBrowserCase(project, join(dataRoot(), 'checkout.e2e.spec.ts'), runtime),
      /path is outside the authorized root/,
    );
    await assert.rejects(
      () => runBrowserCase(project, join(project, 'checkout.e2e.spec.ts'), isWindows ? 'E:/agent' : dirname(dataRoot())),
      /outside the authorized root|below the data root/,
    );
  } finally {
    rmSync(fixtureBase(project), { recursive: true, force: true });
  }
});

test('requires a dedicated browser case before spawning the pinned Playwright CLI', async () => {
  const { project, runtime } = fixture();
  try {
    await assert.rejects(
      () => runBrowserCase(project, join(project, 'check.test.ts'), runtime),
      /browser case filename/i,
    );
  } finally {
    rmSync(fixtureBase(project), { recursive: true, force: true });
  }
});

test('runBrowserCase parses a real no-browser Playwright report', { skip: noPlaywright }, async () => {
  const { project, runtime } = fixture();
  try {
    const casePath = join(project, 'empty.e2e.spec.mjs');
    writeFileSync(casePath, testImport + "test('pass', () => {});\n");
    const result = await runBrowserCase(project, casePath, runtime);
    assert.equal(result.pass, true, result.output.slice(0, 850));
    assert.equal(result.total, 1);
    assert.equal(result.failedAssertions, false);
  } finally {
    rmSync(fixtureBase(project), { recursive: true, force: true });
  }
});

test('runBrowserCase marks failed assertions from the current report only', { skip: noPlaywright }, async () => {
  const { project, runtime } = fixture();
  try {
    const casePath = join(project, 'failed.e2e.spec.mjs');
    writeFileSync(casePath, testImport + "test('fail', () => { throw new Error('assertion failed'); });\n");
    const result = await runBrowserCase(project, casePath, runtime);
    assert.equal(result.pass, false);
    assert.equal(result.failedAssertions, true, result.output.slice(0, 850));
    assert.equal(result.total, 1);
    assert.equal(result.passed, 0);
    assert.equal(result.skipped, 0);
  } finally {
    rmSync(fixtureBase(project), { recursive: true, force: true });
  }
});

function fixtureBase(project: string): string {
  const base = realpathSync.native(dirname(project));
  const root = realpathSync.native(tmpRoot);
  assert.equal(dirname(base), root);
  assert.ok(base.toLowerCase().startsWith(join(root, 'harness-web-evidence-').toLowerCase()));
  return base;
}
