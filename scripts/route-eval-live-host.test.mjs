/** Exercise the route evaluator host’s allowlisted input and read-only reconciliation. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadScenarios } from './route-eval.mjs';
import { bindCandidatePaths, createGatewayUsageLookup, createLiveRouteHost } from './route-eval-live-host.mjs';

test('legacy CLI has no live capability even before native setup or gateway lookup', async () => {
  await assert.rejects(() => createLiveRouteHost({ env: {} }), /历史回放/);
  assert.throws(() => createGatewayUsageLookup({}), /回放/);
});

test('live CLI planning renders all 27 tasks without native setup or a model request', () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./route-eval.mjs', import.meta.url)),
    '--sampler', 'live', '--dry-run'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).planned, 27);
});

test('the three fixed scenarios expose their fixtures and only their own test paths', () => {
  const scenarios = loadScenarios().map(bindCandidatePaths);
  assert.equal(scenarios.length, 3);
  for (const scenario of scenarios) {
    assert.deepEqual(scenario.candidateFiles, [...scenario.files, scenario.verify.command.at(-1)]);
    const changed = structuredClone(scenario);
    changed.verify.command.push('../foreign.test.ts');
    assert.throws(() => bindCandidatePaths(changed), /固定检查/);
  }
});

test('usage reconciliation ignores unrelated rows and refuses conflicting matches', async () => {
  const row = { response_id: 'owned', provider: 'sample', providerAccount: 'test-account', req: 'sample/model' };
  const options = { agent: 'trutina-route-eval', account: 'test-account', attempts: 1 };
  const exact = createGatewayUsageLookup({ ...options, fetcher: async (url, init) => {
    assert.equal(url.pathname, '/v1/magpie/usage/requests');
    assert.equal(url.searchParams.get('agent'), 'trutina-route-eval');
    assert.equal(init.redirect, 'error');
    return Response.json({ rows: [{ ...row, response_id: 'other' }, row] });
  } });
  assert.deepEqual(await exact('owned'), row);
  for (const rows of [[row, { ...row }], [{ ...row, providerAccount: 'another-account' }]]) {
    const lookup = createGatewayUsageLookup({ ...options, fetcher: async () => Response.json({ rows }) });
    await assert.rejects(() => lookup('owned'), /账本/);
  }
});
