/** Verify that user settings resources never mutate the records they describe. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createSettingsResources } from '../../src/chat/settings-resources.ts';
import { defaultSettings } from '../../src/chat/store.ts';
import type { ChatStore } from '../../src/chat/types.ts';
import { readSupervisorPolicy } from '../../src/chat/supervisor-config.ts';

/** Simulate two independent handlers over one synchronous ChatStore state table. */
function fixture() {
  const table = new Map<string, unknown>();
  const store = {
    getState: (key: string) => structuredClone(table.get(key) ?? null),
    setState: (key: string, value: unknown) => table.set(key, structuredClone(value)),
  } as unknown as ChatStore;
  const settings = defaultSettings();
  settings.bot.persona = 'never-export-this';
  settings.engine.fallbackModelId = 'never-export-this';
  const connect = () => createSettingsResources(store, { get: () => settings });
  return { table, settings, connect };
}

test('general snapshots allowlist display, input and budget only, preserving defaults and secrets', () => {
  const { settings, connect, table } = fixture();
  settings.theme = 'dark';
  settings.engine.turnBudgetTokens = 567;
  const call = connect();
  const result = call('create', { kind: 'general', name: '  阅读  ' }) as any;
  assert.equal(result.item.name, '阅读');
  assert.equal(result.item.data.theme, 'dark');
  assert.deepEqual(result.item.data.engine, { turnBudgetTokens: 567 });
  assert.deepEqual(result.item.data.compaction, settings.compaction);
  assert.doesNotMatch(JSON.stringify([...table.values()]), /never-export-this|approval|permission|bot|shell|protectedRoots/i);
  const read = connect()('list', { kind: 'general' }) as any;
  assert.equal(read.defaults.theme, 'system');
  assert.deepEqual(read.items, [result.item]);
  assert.throws(() => call('create', { kind: 'general', name: '越权', data: { permission: 'all' } }));
  assert.throws(() => call('create', { kind: 'general', name: '阅读' }));
  assert.equal(settings.theme, 'dark');
});

test('usage view revisions guard rename, copy, archive, restore and permanent delete across handlers', () => {
  const { connect, table } = fixture();
  const a = connect(), b = connect();
  const kind = 'usage';
  const data = { days: '30', agent: '', channel: 'user', model: '' };
  const { item } = a('create', { kind, data, name: '报表' }) as any;
  const ref = { kind, id: item.id, expectedRevision: 1 };
  assert.deepEqual((b('get', { kind, id: item.id }) as any).item.data, data);
  const updated = b('update', { ...ref, name: '本周', data: { ...data, days: '7' } }) as any;
  assert.equal(updated.item.revision, 2);
  assert.equal(updated.item.data.days, '7');
  for (const action of ['update', 'copy', 'archive', 'restore', 'delete']) {
    assert.throws(() => a(action, { ...ref, ...(['update','copy'].includes(action) ? { name: '旧' } : {}) }), { status: 409 });
  }
  ref.expectedRevision = 2;
  const copy = (a('copy', { ...ref, name: '第二份' }) as any).item;
  assert.notEqual(item.id, copy.id);
  assert.deepEqual(copy.data, updated.item.data);
  assert.throws(() => a('delete', ref));
  assert.equal((a('archive', ref) as any).item.archived, true);
  assert.equal((a('restore', { ...ref, expectedRevision: 3 }) as any).item.archived, false);
  a('archive', { ...ref, expectedRevision: 4 });
  a('delete', { ...ref, expectedRevision: 5 });
  assert.deepEqual((b('list', { kind }) as any).items, [copy]);
  assert.equal(table.size, 1);
});

test('resource entry rejects billing writes, unknown keys, missing revisions and invalid filters', () => {
  const { connect, table } = fixture();
  const call = connect();
  const base = { kind: 'usage', name: '审计', data: { days: '7', model: '', agent: '', channel: '' } };
  for (const bad of [{ kind: 'ledger' }, { kind: '__proto__' }, { name: ' ' }, { apiKey: 'private' },
    { data: { ...base.data, rows: [] } }, { data: { ...base.data, days: '8' } }, { data: { ...base.data, agent: {} } }]) {
    assert.throws(() => call('create', { ...base, ...bad }));
  }
  assert.throws(() => call('apply', base));
  assert.equal(table.size, 0);
  const { item } = call('create', base) as any;
  assert.throws(() => call('archive', { kind: base.kind, id: item.id }));
  assert.equal((call('get', { kind: base.kind, id: item.id }) as any).item.revision, 1);
});

test('policy presets read the real policy revision, never grant access or replace it', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE state (key TEXT PRIMARY KEY, json TEXT NOT NULL)');
    const store = {
      db,
      getState: (key: string) => JSON.parse(String(db.prepare('SELECT json FROM state WHERE key=?').get(key)?.json ?? 'null')),
      setState: (key: string, value: unknown) => db.prepare('INSERT OR REPLACE INTO state VALUES (?,?)').run(key, JSON.stringify(value)),
    } as unknown as ChatStore;
    const call = createSettingsResources(store, { get: defaultSettings });
    const before = readSupervisorPolicy(store);
    const body = { kind: 'policy', name: '默认', sourceRevision: 0 };
    assert.throws(() => call('create', { ...body, sourceRevision: 1 }), { status: 409 });
    assert.throws(() => call('create', { ...body, data: { mode: 'auto' } }));
    assert.deepEqual((call('create', body) as any).item.data, before.policy);
    assert.deepEqual(readSupervisorPolicy(store), before);
  } finally { db.close(); }
});

test('role drafts pin an existing builtin fingerprint without a writable prompt, tools or runtime registration', () => {
  const { connect } = fixture();
  const call = connect();
  const body = { kind: 'role', name: '探索副本', data: { source: 'explore', description: '仅供研究' } };
  for (const bad of [{ source: '../escape' }, { source: 'not-a-real-role' }, { body: 'overwrite' }, { tools: ['write'] }]) {
    assert.throws(() => call('create', { ...body, data: { ...body.data, ...bad } }));
  }
  const { item } = call('create', body) as any;
  assert.match(item.data.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(item.data.body, undefined);
  assert.equal(item.data.source, 'explore');
  assert.equal(item.data.description, '仅供研究');
  const changed = call('update', { kind: 'role', id: item.id, expectedRevision: 1, data: { description: '复查' } }) as any;
  assert.equal(changed.item.data.description, '复查');
  assert.equal(changed.item.data.fingerprint, item.data.fingerprint);
});
