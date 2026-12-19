/** Separate historical role scoring from production ownership and dispatch. All fixtures are local. */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import * as routing from '../src/chat/expert-route.ts';
import { tmpRoot } from '../tests/helpers/platform.ts';
import { offlineAdapter, runRouteEval } from './route-eval.mjs';

const profiles = ['debug', 'test-writer', 'verify', 'general-purpose'].map(name => ({
  name, description: name, dispatchReason: null, tools: ['read'], body: 'fixture ' + name,
}));
const request = '修复 src/widget.ts 并补测试';
const files = ['src/widget.ts'];
const cell = { id: 'local:auto:1' };

test('local ranking keeps production scores, fingerprints and rejection reasons when ranking is allowed', () => {
  assert.equal(typeof routing.rankExpertRoles, 'function');
  for (const text of ['排查故障根因', '@expert:verify 排查故障根因', '实现这个需求', '你好']) {
    const input = { text, profiles };
    const ranked = routing.rankExpertRoles(input);
    const production = routing.routeExperts({ ...input, mode: 'auto' });
    assert.deepEqual(ranked.candidates, production.candidates);
    assert.deepEqual(ranked.selected, production.selected);
    assert.equal(ranked.fingerprint, production.fingerprint);
    assert.equal(ranked.reason, production.reason);
  }
  const ranked = routing.rankExpertRoles({ text: request, files, profiles });
  assert.equal(ranked.selected.name, 'test-writer');
  assert.equal(ranked.fingerprint, routing.fingerprintRole('fixture test-writer'));
  assert.ok(ranked.candidates.some(c => c.name === 'verify' && c.rejections.length));
  assert.ok(ranked.candidates.every(c => !c.writeDomain.length));
});

test('a production write stays with main and still needs authority for every deliverable', () => {
  const input = { text: request, files, profiles, mode: 'auto', project: tmpRoot };
  const preview = routing.routeExperts(input);
  assert.equal(preview.selected?.name, 'main');
  assert.equal(preview.plan.topology, 'blocked');
  const spec = '修改 src/widget.ts。新建 tests/widget.test.ts。运行 node --test tests/widget.test.ts';
  const paths = [...files, 'tests/widget.test.ts'];
  for (const allowed of [true, false]) {
    const result = routing.routeExperts({ ...input, spec, authority: {
      dataPaths: paths, writePaths: allowed ? paths : [], leasedPaths: paths, tools: ['read', 'edit', 'write'],
    } });
    assert.equal(result.plan.topology, allowed ? 'single' : 'blocked');
    assert.deepEqual(result.plan.deliverables.map(d => d.writer), allowed ? ['main', 'main'] : [null, null]);
    assert.equal(result.selected, null);
    assert.equal(result.calls, 0);
  }
});

test('historical auto ranks before looking up the patch and never consults manual or expected picks', async () => {
  const patch = { 'tests/widget.test.ts': 'synthetic fixture' };
  const wrong = { debug: patch, main: patch };
  const scenario = {
    request, files,
    get expectedExpert() { assert.fail('reference answer read'); },
    get manualExpert() { assert.fail('manual pick read'); },
    get singleExpert() { assert.fail('single pick read'); },
  };
  for (const patches of [undefined, wrong, Object.create({ 'test-writer': patch }), { 'test-writer': patch }]) {
    const input = Object.create(scenario);
    if (patches) input.patches = new Proxy(patches, {
      ownKeys() { assert.fail('patch keys enumerated'); },
      get(target, key) { assert.equal(key, 'test-writer'); return target[key]; },
    });
    const outcome = await offlineAdapter({ scenario: input, mode: 'auto', cell, sandbox: tmpRoot });
    assert.equal(outcome.expert, 'test-writer');
    assert.deepEqual(outcome.files, patches && Object.hasOwn(patches, 'test-writer') ? patch : {});
    assert.equal(outcome.simulated, true);
    assert.deepEqual(outcome.requests.map(r => r.stage), ['main', 'child']);
    assert.equal(outcome.requests[1].parentRequestId, outcome.requests[0].requestId);
  }
});

test('main ownership and questions never create a synthetic child', async () => {
  const scenario = { request: '你好', manualExpert: 'main', patches: { main: { 'wrong.txt': 'unexpected' } } };
  for (const mode of ['auto', 'manual']) {
    const outcome = await offlineAdapter({ scenario, mode, cell, sandbox: tmpRoot });
    assert.equal(outcome.expert, null);
    assert.deepEqual(outcome.files, {});
    assert.deepEqual(outcome.requests.map(r => r.stage), ['main']);
  }
});

test('the saved offline report distinguishes synthetic requests from real production traffic', async () => {
  const outDir = mkdtempSync(join(tmpRoot, 'route-role-replay-'));
  const scenario = { id: 'fixture', request, files, fixture: {}, verify: { command: [process.execPath, '--version'] } };
  const report = await runRouteEval({ scenarios: [scenario], outDir, modes: ['auto'], repetitions: 1, sampler: 'offline' });
  assert.equal(report.kind, 'offline-rehearsal');
  assert.equal(report.requests, 2);
  assert.deepEqual(report.replay, { method: 'historical role match', artifacts: 'synthetic reference patches',
    production: false, realRequests: 0 });
  assert.deepEqual(JSON.parse(readFileSync(join(outDir, 'report.json'), 'utf8')).replay, report.replay);
});
