import assert from 'node:assert/strict';
import { promisify } from 'node:util';
import { execFile, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createEventBus, openChatStore } from '../../src/chat/store.ts';
import fs from 'node:fs';
import { readMemoryFiles } from '../../src/chat/memory-files.ts';
import { syncBuiltinESMExports } from 'node:module';
import { sharedMemoryFilter } from '../../src/chat/memory-scope.ts';
import { defaultSettings } from '../../src/chat/store.ts';
import { changeEntry, memoryDir, memoryEntries, memorySnapshot, undoMemory } from '../../src/chat/memory.ts';
import { videoLessons } from '../../src/chat/video-lessons.ts';
import type { ChatHttpContext } from '../../src/chat/http.ts';
import { startWorkbench } from '../../src/workbench/server.ts';
import { tmpRoot } from '../helpers/platform.ts';

test('video QA decisions bind the displayed text, project and conversation and survive reopening', async () => {
  const runtime = mkdtempSync(join(tmpRoot, 'video-lesson-'));
  const root = join(runtime, 'projects');
  let store = openChatStore(runtime);
  const service = () => videoLessons(runtime, store, () => root);
  const controller = { list: () => ({ tasks: [] }), inspect: () => null, create: () => ({}), act: () => ({}) };
  const chat: Pick<ChatHttpContext, 'bus' | 'videoLessons'> = { bus: createEventBus(), videoLessons: service() };
  const handle = await startWorkbench(controller, { port: 0, chat: chat as ChatHttpContext });
  const url = new URL(handle.url);
  const key = new URLSearchParams(url.hash.slice(1)).get('key');
  const request = (patch = {}) => fetch(url.origin + '/api/chat/video/lessons', {
    method: 'POST', headers: { authorization: `Bearer ${key}`, origin: url.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ conversationId: 'c1', slug: 'one', ...patch }),
  });
  try {
    const fixture = '# QA\n- 复核首帧字幕。\n- 使用默认时长。\n- 复核末帧。';
    for (const slug of ['one', 'two']) {
      const dir = join(root, slug);
      mkdirSync(join(dir, 'qa'), { recursive: true });
      store.setState('video:project:' + slug, { conversationId: 'c1', slug, dir });
      writeFileSync(join(dir, 'qa', 'lessons-proposed.md'), fixture);
    }
    const listed = await request();
    assert.equal(listed.status, 200);
    const proposals: ReturnType<ReturnType<typeof service>['list']> = await listed.json();
    assert.deepEqual(proposals.map(p => p.status), ['pending', 'pending', 'pending']);
    assert.equal(memoryEntries(runtime).memory.entries.length, 0);
    const [approve, reject, stale] = proposals.map(p => ({ id: p.id, decision: 'approve' }));
    assert.equal((await request({ ...approve, conversationId: 'c2' })).status, 404);
    assert.equal((await request({ ...approve, slug: 'two' })).status, 409);
    assert.equal((await request({ ...reject, decision: 'reject' })).status, 200);
    assert.equal((await request(reject)).status, 409);
    writeFileSync(join(root, 'one', 'qa', 'lessons-proposed.md'), fixture.replace('末帧', '尾帧'));
    assert.equal((await request(stale)).status, 409);
    assert.equal(memoryEntries(runtime).memory.entries.length, 0);
    const results = await Promise.all([request(approve), request(approve)]);
    assert.deepEqual(results.map(r => r.status), [200, 200]);
    store.db.close();
    store = openChatStore(runtime);
    const reopened = service();
    assert.deepEqual(reopened.list('c1', 'one').map(p => p.status), ['approved', 'rejected', 'pending']);
    await reopened.decide('c1', 'one', approve.id, 'approve');
    const memory = memoryEntries(runtime).memory;
    assert.deepEqual(memory.entries.map(e => e.text), ['复核首帧字幕。']);
    assert.equal(memory.history, 1);
    assert.equal(memory.entries[0].meta?.conversationId, 'c1');
    assert.equal(memory.entries[0].meta?.project, join(root, 'one'));
  } finally {
    await handle.close();
    store.db.close();
    rmSync(runtime, { recursive: true, force: true });
  }
});

function approvalFixture(t: import('node:test').TestContext) {
  const runtime = mkdtempSync(join(tmpRoot, 'qa-interrupt-'));
  const slug = 'private-project';
  const project = join(runtime, slug);
  const text = '交付前复核字幕。';
  const conversationId = 'private-conversation';
  mkdirSync(join(project, 'qa'), { recursive: true });
  writeFileSync(join(project, 'qa', 'lessons-proposed.md'), text);
  let store = openChatStore(runtime);
  store.setState('video:project:' + slug, { slug, dir: project, conversationId });
  t.after(() => { store.db.close(); rmSync(runtime, { recursive: true, force: true }); });
  const service = () => videoLessons(runtime, store, () => runtime);
  const proposal = () => service().list(conversationId, slug)[0];
  const approve = () => service().decide(conversationId, slug, proposal().id, 'approve');
  const excludedSnapshot = (excluded: string) => {
    const settings = defaultSettings();
    assert.ok(settings.assistant);
    settings.assistant = { ...settings.assistant, excludedProjects: [excluded] };
    const keep = sharedMemoryFilter({ settings, store, conversation: { origin: 'assistant' } } as Parameters<typeof sharedMemoryFilter>[0]);
    return memorySnapshot(runtime, {}, { keep }).join('\n');
  };
  return { runtime, project, text, conversationId, proposal, approve, excludedSnapshot, store,
    reopen() { store.db.close(); store = openChatStore(runtime); } };
}

for (const stopAt of ['before ledger', 'after ledger', 'projecting MEMORY.md']) {
  test(`approval retries after interrupted rename: ${stopAt}`, async t => {
    const f = approvalFixture(t);
    const rename = fs.renameSync;
    const hook = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
      const ledger = /stage-[0-9a-f-]{36}$/.test(String(from));
      if (ledger && stopAt === 'before ledger') throw Error('simulated process interruption');
      if (to === join(memoryDir(f.runtime), 'MEMORY.md') && stopAt === 'projecting MEMORY.md') throw Error('simulated process interruption');
      rename(from, to);
      if (ledger && stopAt === 'after ledger') throw Error('simulated process interruption');
    });
    syncBuiltinESMExports();
    try { await assert.rejects(f.approve(), /simulated process interruption/); }
    finally { hook.mock.restore(); syncBuiltinESMExports(); }
    f.reopen();
    const before = memoryEntries(f.runtime).memory;
    assert.equal(before.entries.length, stopAt === 'before ledger' ? 0 : 1);
    assert.equal(f.proposal().status, 'approving');
    assert.ok(!f.excludedSnapshot(f.project).includes(f.text));
    await f.approve();
    await f.approve();
    const memory = memoryEntries(f.runtime).memory;
    assert.equal(memory.entries.length, 1);
    assert.equal(memory.entries[0].meta?.project, f.project);
    assert.equal(memory.entries[0].meta?.conversationId, f.conversationId);
    assert.equal(memory.history, 1);
    assert.equal(f.proposal().status, 'approved');
    assert.ok(!f.excludedSnapshot(f.project).includes(f.text));
  });
}

for (const target of ['memory', 'user'] as const) {
  test(`same text in foreign ${target} retains its provenance and exclusion`, async t => {
    const f = approvalFixture(t);
    const foreign = join(f.runtime, 'excluded');
    await changeEntry(f.runtime, target, { kind: 'add', text: f.text }, { meta: { source: 'user', project: foreign, conversationId: 'other' } });
    const before = memoryEntries(f.runtime);
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(f.approve(), { status: 409 });
      f.reopen();
      assert.equal(f.proposal().status, 'pending');
      assert.deepEqual(memoryEntries(f.runtime), before);
      assert.ok(!f.excludedSnapshot(foreign).includes(f.text));
    }
  });
}

test('legacy interrupted approval cannot claim unattributed text', async t => {
  const f = approvalFixture(t);
  mkdirSync(memoryDir(f.runtime), { recursive: true });
  writeFileSync(join(memoryDir(f.runtime), 'MEMORY.md'), f.text);
  f.store.setState('video:lesson:' + f.proposal().id, 'approving');
  const before = memoryEntries(f.runtime);
  f.reopen();
  await assert.rejects(f.approve(), { status: 409 });
  assert.deepEqual(memoryEntries(f.runtime), before);
  assert.equal(f.proposal().status, 'pending');
});

test('process exit after publishing body can resume without another history entry', async t => {
  const f = approvalFixture(t);
  const script = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { openChatStore } from ${JSON.stringify(new URL('../../src/chat/store.ts', import.meta.url).href)};
    import { videoLessons } from ${JSON.stringify(new URL('../../src/chat/video-lessons.ts', import.meta.url).href)};
    const [runtime, conversationId] = process.argv.slice(1);
    const service = videoLessons(runtime, openChatStore(runtime), () => runtime);
    const [proposal] = service.list(conversationId, 'private-project');
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (/stage-[0-9a-f-]{36}$/.test(String(from))) process.exit(37);
    };
    syncBuiltinESMExports();
    await service.decide(conversationId, 'private-project', proposal.id, 'approve');
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, f.runtime, f.conversationId], { encoding: 'utf8', timeout: 10000 });
  assert.equal(child.status, 37, child.stderr);
  f.reopen();
  assert.equal(f.proposal().status, 'approving');
  const before = memoryEntries(f.runtime);
  assert.equal(before.memory.entries[0].meta?.lessonId, f.proposal().id);
  assert.ok(!f.excludedSnapshot(f.project).includes(f.text));
  await f.approve();
  assert.equal(f.proposal().status, 'approved');
  assert.deepEqual(memoryEntries(f.runtime), before);
  const rows = readMemoryFiles(f.runtime).entries.filter(row => row.type === 'lesson');
  assert.deepEqual(rows.map(row => [row.scope, row.status, row.text]), [[`project:${f.project}`, 'active', f.text]]);
});


test('deleting and undoing an approved lesson restores its original scoped row', async t => {
  const f = approvalFixture(t);
  await f.approve();
  const lesson = () => readMemoryFiles(f.runtime).entries.find(row => row.type === 'lesson')!;
  const prior = lesson();
  const {index,hash} = memoryEntries(f.runtime).memory.entries[0];
  await changeEntry(f.runtime, 'memory', {kind:'delete',index,hash});
  assert.equal(lesson().status, 'archived');
  await undoMemory(f.runtime, 'memory');
  assert.deepEqual({...lesson(),updated:prior.updated}, prior);
});

test('two approving processes publish one project lesson and one undo record', async t => {
  const f = approvalFixture(t);
  const script = `import {openChatStore} from ${JSON.stringify(new URL('../../src/chat/store.ts', import.meta.url).href)};
    import {videoLessons} from ${JSON.stringify(new URL('../../src/chat/video-lessons.ts', import.meta.url).href)};
    const [dir,c,id] = process.argv.slice(1);
    const store = openChatStore(dir);
    const result = await videoLessons(dir,store,()=>dir).decide(c,'private-project',id,'approve');
    console.log(result.status);store.db.close();`;
  const args = ['--input-type=module','-e',script,f.runtime,f.conversationId,f.proposal().id];
  const results = await Promise.all([promisify(execFile)(process.execPath,args),promisify(execFile)(process.execPath,args)]);
  assert.deepEqual(results.map(r => r.stdout.trim()), ['approved','approved']);
  assert.equal(memoryEntries(f.runtime).memory.history,1);
  assert.equal(readMemoryFiles(f.runtime).entries.filter(row => row.type === 'lesson').length,1);
});
