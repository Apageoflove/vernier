import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { openChatStore } from '../../src/chat/store.ts';
import {
  checkSupervisorCost, defaultSupervisorPolicy, independentSupervisorModels, readSupervisorPolicy, replaceSupervisorPolicy,
  resolveSupervisorModel, supervisorPolicyLimits, type SupervisorPolicy,
} from '../../src/chat/supervisor-config.ts';
import { tmpRoot } from '../helpers/platform.ts';

function fixture(t: TestContext) {
  const runtime = mkdtempSync(join(tmpRoot, 'supervisor-config-'));
  const stores: ReturnType<typeof openChatStore>[] = [];
  t.after(() => {
    for (const store of stores) store.db.close();
    rmSync(runtime, { recursive: true, force: true });
  });
  return () => {
    const store = openChatStore(runtime);
    stores.push(store);
    return store;
  };
}

const autoPolicy: SupervisorPolicy = {
  ...defaultSupervisorPolicy(),
  mode: 'auto',
  tierModels: { T1: 'inherit', T2: 'test/mid', T3: 'test/high' },
  modelAllowlist: ['test/session', 'test/mid', 'test/high'],
  maxParallel: 5,
  sessionTokenLimit: 200_000,
  childDurationMs: 60_000,
  costCeilingUSD: 2.5,
};

test('default is locked and explicit opt-in persists across SQLite connections with revision checks', (t) => {
  const open = fixture(t);
  const first = open();
  const second = open();
  const unset = readSupervisorPolicy(first);
  assert.deepEqual(unset, { revision: 0, policy: defaultSupervisorPolicy() });
  assert.equal(unset.policy.mode, 'locked');
  assert.equal(unset.policy.maxParallel, 4);
  assert.deepEqual(unset.policy.modelAllowlist, []);
  assert.equal(resolveSupervisorModel(unset.policy, 'T1', 'test/session'), null);
  assert.equal(readSupervisorPolicy(second).revision, 0);

  const enabled = replaceSupervisorPolicy(first, 0, autoPolicy);
  assert.deepEqual(enabled, { revision: 1, policy: autoPolicy });
  assert.deepEqual(readSupervisorPolicy(second), enabled);
  assert.throws(() => replaceSupervisorPolicy(second, 0, unset.policy), { code: 'revision-conflict' });
  assert.deepEqual(readSupervisorPolicy(first), enabled);

  const relocked = replaceSupervisorPolicy(second, 1, { ...autoPolicy, mode: 'locked' });
  assert.equal(relocked.revision, 2);
  assert.deepEqual(readSupervisorPolicy(open()), relocked);
  assert.equal(resolveSupervisorModel(relocked.policy, 'T2', 'test/session'), 'test/mid');
});

test('tier resolution requires exact allowlist membership for inherited models', () => {
  assert.equal(resolveSupervisorModel(autoPolicy, 'T1', 'test/session'), 'test/session');
  assert.equal(resolveSupervisorModel(autoPolicy, 'T1', 'test/Session'), null);
  assert.equal(resolveSupervisorModel(autoPolicy, 'T1', 'test/elsewhere'), null);
  assert.equal(resolveSupervisorModel(autoPolicy, 'T2', 'test/elsewhere'), 'test/mid');
  assert.equal(resolveSupervisorModel(autoPolicy, 'T3', 'test/elsewhere'), 'test/high');
});

test('malformed replacement inputs preserve the active policy and revision', (t) => {
  const store = fixture(t)();
  const active = replaceSupervisorPolicy(store, 0, autoPolicy);
  const getter = Object.defineProperty({ ...autoPolicy }, 'mode', {
    get() { assert.fail('a policy accessor was executed'); },
  });
  const accessorList = Object.defineProperty(['test/session'], '0', {
    get() { assert.fail('an allowlist accessor was executed'); },
  });
  const invalid: unknown[] = [
    { ...autoPolicy, mode: true }, { ...autoPolicy, unrecognized: true }, getter, Object.create(autoPolicy),
    { ...autoPolicy, tierModels: { T1: 'inherit', T2: 'test/mid' } },
    { ...autoPolicy, tierModels: { ...autoPolicy.tierModels, T3: 'test/unlisted' } },
    { ...autoPolicy, modelAllowlist: ['test/session', 'test/session'] },
    { ...autoPolicy, modelAllowlist: ['test/session', ' inherit'] },
    { ...autoPolicy, modelAllowlist: accessorList },
    ...[2, 6, 3.5, '4'].map(maxParallel => ({ ...autoPolicy, maxParallel })),
    ...[0, supervisorPolicyLimits.sessionTokenLimit.max + 1].map(sessionTokenLimit => ({ ...autoPolicy, sessionTokenLimit })),
    ...[999, supervisorPolicyLimits.childDurationMs.max + 1].map(childDurationMs => ({ ...autoPolicy, childDurationMs })),
    ...[-1, Infinity, NaN, undefined].map(costCeilingUSD => ({ ...autoPolicy, costCeilingUSD })),
  ];
  for (const policy of invalid) {
    assert.throws(() => replaceSupervisorPolicy(store, active.revision, policy), { code: 'invalid-policy' });
    assert.deepEqual(readSupervisorPolicy(store), active);
  }
  assert.throws(() => replaceSupervisorPolicy(store, -1, autoPolicy), { code: 'invalid-revision' });
  assert.deepEqual(readSupervisorPolicy(store), active);
  assert.equal(replaceSupervisorPolicy(store, active.revision, { ...autoPolicy, maxParallel: 3 }).policy.maxParallel, 3);
});

test('invalid persisted policies resolve to locked and cannot be overwritten with a stale revision', (t) => {
  const store = fixture(t)();
  replaceSupervisorPolicy(store, 0, autoPolicy);
  const update = store.db.prepare('UPDATE state SET json = ? WHERE key = ?');
  const read = store.db.prepare('SELECT json FROM state WHERE key = ?');
  for (const json of [
    '{', 'null',
    JSON.stringify({ version: 2, revision: 1, policy: autoPolicy }),
    JSON.stringify({ version: 1, revision: 0, policy: autoPolicy }),
    JSON.stringify({ version: 1, revision: 1, policy: { ...autoPolicy, sessionTokenLimit: 0 } }),
  ]) {
    update.run(json, 'supervisor:policy');
    assert.deepEqual(readSupervisorPolicy(store), { revision: null, policy: defaultSupervisorPolicy() });
    for (const revision of [0, 1]) {
      assert.throws(() => replaceSupervisorPolicy(store, revision, autoPolicy), { code: 'invalid-state' });
    }
    assert.equal(read.get('supervisor:policy')?.json, json);
  }
});

test('unknown price is distinct from a known zero and blocks only under a monetary ceiling', () => {
  const uncapped = { ...autoPolicy, costCeilingUSD: null };
  assert.deepEqual(checkSupervisorCost(uncapped, null), { status: 'price-unknown', allowed: true });
  assert.deepEqual(checkSupervisorCost(autoPolicy, null), { status: 'price-unknown', allowed: false });
  assert.deepEqual(checkSupervisorCost(autoPolicy, NaN), { status: 'price-unknown', allowed: false });
  assert.deepEqual(checkSupervisorCost(autoPolicy, 2.5), { status: 'priced', allowed: true });
  assert.deepEqual(checkSupervisorCost(autoPolicy, 2.51), { status: 'cost-ceiling', allowed: false });
  const zeroCeiling = { ...autoPolicy, costCeilingUSD: 0 };
  assert.deepEqual(checkSupervisorCost(zeroCeiling, 0), { status: 'priced', allowed: true });
  assert.deepEqual(checkSupervisorCost(zeroCeiling, 0.01), { status: 'cost-ceiling', allowed: false });
});


test('independent verification requires distinct confirmed families for exact models', t => {
  const store = fixture(t)();
  assert.equal(independentSupervisorModels(autoPolicy, 'test/mid', 'test/high'), false);
  const confirmed = replaceSupervisorPolicy(store, 0, { ...autoPolicy,
    modelFamilies: { 'test/mid': 'Example-Family', 'test/high': 'example-family', 'test/session': 'other-family' } });
  assert.deepEqual(confirmed.policy.modelFamilies, {
    'test/mid': 'example-family', 'test/high': 'example-family', 'test/session': 'other-family',
  });
  assert.equal(independentSupervisorModels(confirmed.policy, 'test/mid', 'test/high'), false);
  assert.equal(independentSupervisorModels(confirmed.policy, 'test/mid', 'test/session'), true);
  assert.equal(independentSupervisorModels(confirmed.policy, 'test/mid', 'test/Session'), false);
  for (const modelFamilies of [null, [], { 'test/unlisted': 'family' }, { 'test/high': 'invalid value' }]) {
    assert.throws(() => replaceSupervisorPolicy(store, 1, { ...autoPolicy, modelFamilies }), { code: 'invalid-policy' });
  }
  assert.deepEqual(readSupervisorPolicy(store), confirmed);
});
