/** Verify the host preference command boundary and opt-in turn guidance. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { tmpRoot } from '../helpers/platform.ts';

import { prefsForTurn, runPreferences, seedPreferenceCandidates } from '../../src/host/preferences.ts';

const observedAt = '2026-11-30T00:00:00.000Z';
const confirmedAt = '2026-11-30T12:00:00.000Z';

function runtime() {
  const root = mkdtempSync(`${tmpRoot}/harness-preferences-`);
  const directory = join(root, 'runtime');
  mkdirSync(directory);
  return directory;
}

function propose(runtime: string, key: string, value: string, scope: 'global' | 'user' | `project:${string}`) {
  return runPreferences(runtime, 'memory-propose', {
    key,
    value,
    scope,
    source: 'human-command',
    observedAt,
    explicitUserConfirmation: false,
  }, 'cli').id;
}

test('seeds reviewable rule candidates once and injects only after human confirmation', () => {
  const directory = runtime();
  const ids = seedPreferenceCandidates(directory);
  assert.equal(ids.length, 5);
  assert.equal(new Set(ids).size, 5);
  assert.deepEqual(seedPreferenceCandidates(directory), ids);
  assert.deepEqual(runPreferences(directory, 'memory-list', {}, 'terminal'), {
    command: 'memory-list',
    records: [],
  });
  assert.deepEqual(prefsForTurn(directory), { kind: 'preferences', modelUse: 'human-opt-in', records: [] });

  for (const id of ids) {
    runPreferences(directory, 'memory-confirm', { id, confirmedBy: 'reviewer', confirmedAt }, 'cli');
  }
  const listed = runPreferences(directory, 'memory-list', {}, 'cli');
  assert.ok(listed.records);
  assert.equal(listed.records.length, 5);
  assert.equal(listed.records.filter((record) => record.scope === 'global').length, 5);
  assert.ok(listed.records.every((record) => record.source === 'Codex AGENTS' || record.source === 'ZCode AGENTS'));
  assert.ok(listed.records.every((record) => record.observedAt === observedAt));
  assert.ok(listed.records.every((record) => record.confirmedAt === confirmedAt));

  const guidance = prefsForTurn(directory);
  assert.equal(guidance.kind, 'preferences');
  assert.equal(guidance.modelUse, 'human-opt-in');
  assert.equal(guidance.records.length, 5);
  assert.deepEqual(guidance.records.map((record) => record.id).sort(), [...ids].sort());

  assert.equal(runPreferences(directory, 'memory-revoke', { id: ids[0] }, 'cli').removed, true);
  assert.equal(prefsForTurn(directory).records.length, 4);
  assert.equal(runPreferences(directory, 'memory-revoke', { id: ids[0] }, 'cli').removed, false);

  rmSync(directory, { recursive: true, force: true });
});

test('turn guidance defaults to global and includes only the requested project scope', () => {
  const directory = runtime();
  const globalId = propose(directory, 'globalRule', '全局短指导。', 'global');
  const userId = propose(directory, 'userRule', '用户私密偏好。', 'user');
  const projectId = propose(directory, 'projectRule', '项目短指导。', 'project:example');
  const otherId = propose(directory, 'otherRule', '其他项目。', 'project:other');
  for (const id of [globalId, userId, projectId, otherId]) {
    runPreferences(directory, 'memory-confirm', { id, confirmedBy: 'reviewer', confirmedAt }, 'terminal');
  }

  assert.deepEqual(prefsForTurn(directory).records.map((record) => record.scope), ['global']);
  assert.deepEqual(
    prefsForTurn(directory, 'project:example').records.map((record) => record.scope),
    ['global', 'project:example'],
  );
  assert.deepEqual(
    prefsForTurn(directory, 'project:other').records.map((record) => record.scope),
    ['global', 'project:other'],
  );

  rmSync(directory, { recursive: true, force: true });
});

test('RPC cannot read or change preferences and malformed commands are rejected', () => {
  const directory = runtime();
  const commands = ['memory-propose', 'memory-confirm', 'memory-revoke', 'memory-list'] as const;
  for (const command of commands) {
    assert.throws(
      () => runPreferences(directory, command, {}, 'rpc'),
      /preferences are available only to the human CLI or terminal/i,
      command,
    );
  }

  assert.throws(() => runPreferences(directory, 'memory-list', {}, 'model' as never), /client must be/i);
  // Exercise the runtime command guard with input outside the typed CLI vocabulary.
  assert.throws(() => Reflect.apply(runPreferences, undefined, [directory, 'unknown', {}, 'cli']), /unknown preference command/i);
  assert.throws(() => runPreferences(directory, 'memory-list', null, 'cli'), /args must be an object/i);
  assert.throws(() => runPreferences(directory, 'memory-list', { extra: true }, 'cli'), /unexpected memory-list field/i);
  assert.throws(
    () => runPreferences(directory, 'memory-propose', { key: 'bad', value: 'bad', scope: 'global', source: 'x', observedAt }, 'cli'),
    /explicitUserConfirmation field is required/i,
  );
  assert.throws(
    () => runPreferences(directory, 'memory-propose', {
      key: 'bad', value: 'bad', scope: 'global', source: 'x', observedAt, explicitUserConfirmation: true,
    }, 'cli'),
    /explicitUserConfirmation must be false/i,
  );
  assert.throws(
    () => runPreferences(directory, 'memory-confirm', { id: 'bad', confirmedBy: 'reviewer', confirmedAt }, 'cli'),
    /memory id must be a lowercase sha256 hash/i,
  );
  assert.throws(
    () => runPreferences(directory, 'memory-revoke', { id: 'bad' }, 'cli'),
    /memory id must be a lowercase sha256 hash/i,
  );
  assert.throws(() => runPreferences(directory, 'memory-confirm', { id: 'a'.repeat(64) }, 'cli'), /confirmedBy field is required/i);
  assert.throws(
    () => runPreferences(directory, 'memory-revoke', {}, 'cli'),
    /id field is required/i,
  );

  rmSync(directory, { recursive: true, force: true });
});
