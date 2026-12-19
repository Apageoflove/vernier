/** Drive message actions and startup recovery through a real engine, session file and SQLite database. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createCheckpoints } from '../../src/chat/checkpoints.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { ModelCatalog, Turn } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';

/** Reopening the host must work with model access disabled. */
function open(runtime: string) {
  const store = openChatStore(runtime);
  const models = new Proxy({} as ModelCatalog, { get: () => () => { throw new Error('unexpected model access'); } });
  const engine = createChatEngine({ runtime, store, bus: createEventBus(), models, settings: defaultSettings, extensions: [] });
  return { store, engine, async close() { await engine.close(); store.db.close(); } };
}

/** Persist two editable files and a branch whose prefix is present in a real pi JSONL file. */
function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpRoot, 'rewind-engine-')), runtime = join(root, 'runtime'), project = join(root, 'project');
  mkdirSync(project);
  let host = open(runtime);
  t.after(async () => { await host.close(); rmSync(root, { recursive: true, force: true }); });
  const { id } = host.engine.createConversation({ project }), stamp = '2026-11-01T12:00:00.000Z';
  const dir = join(runtime, 'chat', 'sessions', id), session = join(dir, 'branch.jsonl');
  mkdirSync(dir, { recursive: true });
  const lines = [{ type: 'session', version: 3, id, timestamp: stamp, cwd: project },
    ...['parent', 'child'].map((leaf, index) => ({ type: 'message', id: leaf, parentId: index ? 'parent' : null,
      timestamp: stamp, message: { role: 'user', content: leaf, timestamp: Date.parse(stamp) } }))];
  writeFileSync(session, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
  const parent: Turn = { id: 'one', conversationId: id, userText: 'first', attachments: [], blocks: [], modelId: null,
    startedAt: stamp, endedAt: stamp, access: 'edit', status: 'done', usage: null, undone: false, piLeafBefore: null, piLeafAfter: 'parent' };
  host.store.saveTurn(parent);
  host.store.saveTurn({ ...parent, id: 'two', parentTurnId: 'one', userText: 'second', piLeafBefore: 'parent', piLeafAfter: 'child' });
  host.store.setState(`chat:branch:${id}`, { leaf: 'child' });
  const first = join(project, 'first'), second = join(project, 'second'), cp = createCheckpoints(runtime).forTurn(id, 'two');
  for (const path of [first, second]) {
    writeFileSync(path, 'before'); cp.record(path); writeFileSync(path, 'after'); cp.finalize(path);
  }
  const boundary = () => ({ turns: host.store.listTurns(id, true), branch: host.store.getState(`chat:branch:${id}`),
    session: readFileSync(session), conversation: host.store.getConversation(id) });
  return { id, runtime, first, second, boundary, get host() { return host; },
    async restart() { await host.close(); host = open(runtime); } };
}

const action = { mode: 'retract', turnId: 'two', revertFiles: true };

test('messageAction rejects a human edit anywhere in the approved selection before changing either state', async t => {
  const fixture = setup(t), { engine } = fixture.host, before = fixture.boundary();
  const preview = engine.previewRewind!(fixture.id, action.turnId);
  writeFileSync(fixture.second, 'human');
  await assert.rejects(engine.messageAction!(fixture.id, { ...action, revision: preview.revision }), /冲突|过期/);
  assert.equal(readFileSync(fixture.first, 'utf8'), 'after');
  assert.equal(readFileSync(fixture.second, 'utf8'), 'human');
  assert.deepEqual(fixture.boundary(), before);
  assert.equal(fixture.host.store.getState(`chat:rewind:${fixture.id}`), null);
});

/** Exit after the actual first replacement inside messageAction, bypassing all cleanup handlers. */
function interrupt(runtime: string, id: string, first: string) {
  const code = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { createChatEngine } from ${JSON.stringify(new URL('../../src/chat/engine.ts', import.meta.url).href)};
    import { createEventBus, defaultSettings, openChatStore } from ${JSON.stringify(new URL('../../src/chat/store.ts', import.meta.url).href)};
    const [runtime,id,first] = process.argv.slice(1), rename = fs.renameSync;
    const engine = createChatEngine({runtime,store:openChatStore(runtime),bus:createEventBus(),settings:defaultSettings,
      models:new Proxy({}, {get(){ return () => {throw Error('unexpected model access')} }}),extensions:[]});
    fs.renameSync = (source,target) => { rename(source,target); if(target === first) process.exit(73); };
    syncBuiltinESMExports();
    await engine.messageAction(id, {mode:'retract',turnId:'two',revertFiles:true});
  `;
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', code, runtime, id, first],
    { timeout: 20000, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 73, result.stderr || String(result.error));
}

for (const humanEdit of [false, true]) test(`startup recovers interrupted messageAction and preserves the session (later edit ${humanEdit})`, { timeout: 25000 }, async t => {
  const fixture = setup(t), before = fixture.boundary(), key = `chat:rewind:${fixture.id}`;
  interrupt(fixture.runtime, fixture.id, fixture.first);
  assert.equal(readFileSync(fixture.first, 'utf8'), 'before');
  assert.deepEqual(fixture.boundary(), before);
  const pending = fixture.host.store.getState<{ checkpoint: string; branch: unknown }>(key);
  assert.equal(pending?.checkpoint, 'two');
  assert.deepEqual(pending.branch, { leaf: 'parent', visibleIds: ['one'] });
  if (humanEdit) writeFileSync(fixture.first, 'my newer change');
  writeFileSync(fixture.second, 'my untouched change');
  await fixture.restart();
  assert.deepEqual(fixture.boundary(), before);
  assert.equal(readFileSync(fixture.first, 'utf8'), humanEdit ? 'my newer change' : 'after');
  assert.equal(readFileSync(fixture.second, 'utf8'), 'my untouched change');
  if (humanEdit) {
    await assert.rejects(fixture.host.engine.messageAction!(fixture.id, action), /恢复/);
    assert.ok(fixture.host.engine.previewRewind!(fixture.id, 'two').pending);
    writeFileSync(fixture.first, 'after');
    await fixture.restart();
  }
  assert.equal(fixture.host.store.getState(key), null);
  assert.deepEqual(fixture.boundary(), before);
});
