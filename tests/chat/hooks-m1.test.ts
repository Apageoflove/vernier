import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { openChatStore } from '../../src/chat/store.ts';
import { approveHooks, runHooks, type HookConfig } from '../../src/chat/user-hooks.ts';
import type { Turn, TurnBlock } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';

function fixture(t: TestContext) {
  const project = mkdtempSync(join(tmpRoot, 'm1-hooks-'));
  const runtime = join(project,'runtime');
  const store = openChatStore(runtime);
  t.after(() => { store.db.close(); rmSync(project, { recursive: true, force: true }); });
  const configure = (config: HookConfig) => approveHooks(runtime, store, [], config);
  const stop = (text: string, evidence: TurnBlock[] = [], id = 'now') => runHooks(store, 'Stop',
    { project, conversationId: 'c', turnId: 'now' }, true, undefined,
    { id, blocks: [...evidence, { kind: 'text', id: 'answer', text }] } as Turn);
  return { configure, stop, store, project };
}

test('completion requires host evidence from this turn even with no ledger', async t => {
  const { stop } = fixture(t);
  const tool: TurnBlock = { kind: 'tool', id: 'check', name: 'bash', args: {}, result: '1 test passed', startedAt: 'start', endedAt: 'end', status: 'done' };
  assert.equal((await stop('已完成。测试全部通过。')).blocked, true);
  assert.equal((await stop('已完成。', [{ ...tool, status: 'error' }])).blocked, true);
  assert.equal((await stop('Done.', [{ ...tool, name: 'ledger_update' }])).blocked, true);
  assert.equal((await stop('Done.', [tool], 'previous')).blocked, true);
  assert.equal((await stop('Done.', [tool])).blocked, false);
  assert.equal((await stop('Not completed yet.')).blocked, false);
  assert.equal((await stop('本轮测试已通过。')).blocked, true);
  assert.equal((await stop('All tests passed.')).blocked, true);
  assert.equal((await stop('All tests passed.', [{ ...tool, name: 'read' }])).blocked, true);
  assert.equal((await stop('No tests passed.')).blocked, false);
  assert.equal((await stop('Not all tests passed.')).blocked, false);
  assert.equal((await stop('Not all of the checks have passed.')).blocked, false);
  assert.equal((await stop('Not all tests passed. All checks passed.')).blocked, true);
  assert.equal((await stop('本轮测试尚未通过。')).blocked, false);
  assert.equal((await stop('If all tests pass, continue.')).blocked, false);
});

test('command hook subprocess runs in Electron Node mode', async t => {
  const { configure, store, project } = fixture(t);
  const path = join(project, 'node-mode.mjs');
  writeFileSync(path, 'console.log(process.env.ELECTRON_RUN_AS_NODE)');
  configure({hooks:{UserPromptSubmit:[{hooks:[{type:'command',command:`node "${path}"`}]}]}});
  const result = await runHooks(store,'UserPromptSubmit',{project,conversationId:'c',turnId:'t'},false);
  assert.equal(result.text,'1');
});

test('an approved disabled completion hook overrides the default', async t => {
  const { configure, stop } = fixture(t);
  configure({ hooks: { Stop: [{ hooks: [{ type: 'builtin', name: 'completion-gate', enabled: false }] }] } });
  assert.equal((await stop('Done.')).blocked, false);
});

test('builtin exceptions respect allow and the next hook still executes', async t => {
  const { configure, stop, store } = fixture(t);
  configure({ hooks: { Stop: [{ hooks: [
    { type: 'builtin', name: 'ledger-gate', onFailure: 'allow' },
    { type: 'builtin', name: 'verify-gate' },
  ] }] } });
  store.db.exec('CREATE TABLE chat_requirements(wrong TEXT)');
  assert.equal((await stop('处理中')).blocked, false);
  const rows = store.db.prepare('SELECT decision FROM hook_runs ORDER BY sequence').all();
  assert.deepEqual(rows.map(row => row.decision), ['error','allow']);
});

test('a slow builtin is interrupted and a subsequent hook runs', async t => {
  const { configure, stop, store } = fixture(t);
  configure({hooks:{ Stop:[{hooks:[
    {type:'builtin', name:'ledger-gate', timeout:0.05, onFailure:'allow'},
    {type:'builtin', name:'verify-gate'},
  ]}] }});
  // Make fetching the ledger expensive even when the worker starts quickly.
  store.db.exec(`CREATE TABLE chat_requirements(id TEXT, conversation TEXT, turn TEXT, item TEXT);
    CREATE INDEX requirements_by_chat ON chat_requirements(conversation);
    INSERT INTO chat_requirements VALUES ('r', 'c', NULL, '');
    CREATE TABLE slow_rows(n INTEGER);
    WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<300) INSERT INTO slow_rows SELECT v FROM n;
    CREATE VIEW chat_requirement_updates AS SELECT 'r' AS requirement, NULL AS turn, CAST(count(*) AS TEXT) AS item, 1 AS rowid FROM slow_rows a, slow_rows b, slow_rows c;
    CREATE INDEX requirement_updates_by_item ON slow_rows(n)`);
  assert.equal((await stop('处理中')).blocked,false);
  assert.deepEqual(store.db.prepare('SELECT decision FROM hook_runs ORDER BY sequence').all().map(r => r.decision), ['timeout','allow']);
});

test('command failure and timeout allow the next matching action to run', async t => {
  const { configure, store, project } = fixture(t);
  const script = (name:string, source:string) => {
    const path = join(project,name + '.mjs');
    writeFileSync(path,source);
    return `node "${path}"`;
  };
  const fail = script('fail','throw Error("fixture")');
  const hang = script('hang','setInterval(() => {}, 1000)');
  const ok = script('ok','console.log("continued")');
  configure({hooks:{PreToolUse:[{matcher:'read',hooks:[
    {type:'command',command:fail,enabled:false}, {type:'command',command:fail},
    {type:'command',command:hang,timeout:0.1}, {type:'command',command:ok},
  ]}]}});
  const result = await runHooks(store,'PreToolUse',{project,conversationId:'c',turnId:'t',tool:'read'},false);
  assert.equal(result.blocked,false);
  assert.equal(result.text,'continued');
  assert.deepEqual(store.db.prepare('SELECT decision FROM hook_runs ORDER BY sequence').all().map(r => r.decision), ['error','timeout','allow']);
});
