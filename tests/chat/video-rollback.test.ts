import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createModelCatalog } from '../../src/chat/models.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { Attachment, Turn } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';

test('video send rollback, shared hidden references and retryable session deletion after reopen', async t => {
  const root = fs.mkdtempSync(join(tmpRoot, 'video-rollback-'));
  const project = join(root, 'project');
  const runtime = join(root, 'runtime');
  fs.mkdirSync(project);
  const bus = createEventBus();
  const models = createModelCatalog({ runtime, bus, fetcher: async () => { throw Error('unexpected network'); } });
  await models.saveProvider({ id: 'test', name: 'test', api: 'openai-completions', baseUrl: 'http://127.0.0.1:1/v1', template: 'custom', nativeVideo: true, apiKey: '', headers: {}, enabled: true, models: [{ id: 'video', video: true, vision: true }] });
  let store = openChatStore(runtime);
  const open = () => createChatEngine({ runtime, store, bus, models, settings: defaultSettings });
  let engine = open();
  async function reopen() { await engine.close(); store.db.close(); store = openChatStore(runtime); engine = open(); }
  t.after(async () => { t.mock.restoreAll(); syncBuiltinESMExports(); await engine.close(); store.db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const modelId = 'custom:test/video';
  const { id } = engine.createConversation({ project, modelId });
  const scope = models.get(modelId)!.nativeVideoScope!;
  const bytes = fs.readFileSync(new URL('../fixtures/clip-3s-h264.mp4', import.meta.url));
  const video: Attachment = { kind: 'video', mime: 'video/mp4', name: 'test.mp4', path: join(project, 'clip.mp4'), durationSec: 3, sizeBytes: bytes.length, frames: [], original: { scope, dataBase64: bytes.toString('base64') } };
  const dir = join(runtime, 'chat', 'sessions', id);
  const originals = join(dir, 'originals', scope);
  const send = (attachments: Attachment[]) => engine.send(id, { text: 'video', attachments });
  await assert.rejects(send([video, { ...video, sizeBytes: 1 }]), /MP4/);
  assert.ok(!fs.existsSync(originals));
  fs.mkdirSync(originals, { recursive: true });
  const shared = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  fs.writeFileSync(join(originals, shared), bytes);
  const attachment = { ...video, original: undefined, videoRef: shared, videoScope: scope };
  const hidden: Turn = { id: 'branch', conversationId: id, status: 'done', modelId, attachments: [], messages: [{ id: 'm', kind: 'steer', text: 'clip', attachments: [attachment] }], hidden: true, userText: '', blocks: [], usage: null, startedAt: '', endedAt: '', undone: false };
  store.saveTurn(hidden);
  store.saveTurn({ ...hidden, id: 'other-version' });
  const write = fs.writeFileSync;
  let writes = 0;
  t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof write>) => {
    write(...args);
    if (String(args[0]).startsWith(originals) && ++writes === 2) throw Error('synthetic write failure');
  });
  const remove = fs.rmSync;
  t.mock.method(fs, 'rmSync', (...args: Parameters<typeof remove>) => {
    if (String(args[0]).startsWith(originals)) throw Error('busy');
    return remove(...args);
  });
  syncBuiltinESMExports();
  await assert.rejects(send([video, video]), /synthetic write failure/);
  assert.equal(fs.readdirSync(originals).length, 3);
  t.mock.restoreAll(); syncBuiltinESMExports();
  await reopen();
  assert.deepEqual(fs.readdirSync(originals), [shared]);
  store.db.exec("CREATE TRIGGER fail_insert BEFORE INSERT ON turns BEGIN SELECT RAISE(ABORT, 'turn insert failure'); END");
  await assert.rejects(send([video, video]), /turn insert failure/);
  store.db.exec('DROP TRIGGER fail_insert');
  assert.deepEqual(fs.readdirSync(originals), [shared]);
  const history = join(dir, 'session.jsonl');
  fs.writeFileSync(history, 'sdk history');
  t.mock.method(fs, 'rmSync', (...args: Parameters<typeof remove>) => {
    if (String(args[0]) === dir) { remove(history); throw Error('partial delete'); }
    return remove(...args);
  });
  syncBuiltinESMExports();
  await assert.rejects(engine.deleteConversation(id), /partial delete/);
  t.mock.restoreAll(); syncBuiltinESMExports();
  assert.equal(fs.readFileSync(history, 'utf8'), 'sdk history');
  const afterPartialDelete = engine.getConversation(id);
  assert.ok('versions' in afterPartialDelete && Array.isArray(afterPartialDelete.versions));
  assert.equal(afterPartialDelete.versions.length, 2);
  store.db.exec("CREATE TRIGGER fail_delete BEFORE DELETE ON conversations BEGIN SELECT RAISE(ABORT, 'delete failure'); END");
  await assert.rejects(engine.deleteConversation(id), /delete failure/);
  store.db.exec('DROP TRIGGER fail_delete');
  // Simulate process death after staging the backup and removing the live session.
  fs.renameSync(dir, join(runtime, 'chat/delete-recovery', id));
  await reopen();
  assert.deepEqual(fs.readFileSync(join(originals, shared)), bytes);
  assert.equal(fs.readFileSync(history, 'utf8'), 'sdk history');
  if (process.platform === 'win32') {
    const python=process.env.HARNESS_PYTHON;
    const env={ ...process.env, LOCK_FILE: history };
    // Windows CRT opens deny delete sharing. Keep a real lock, not a mocked rm.
    const child=python
      ? spawn(python,['-I','-S','-B','-c','import os; f=open(os.environ["LOCK_FILE"],"rb"); print("locked",flush=True); input(); f.close()'],{env,windowsHide:true})
      : spawn('powershell.exe',['-NoProfile','-Command',"$f=[IO.File]::Open($env:LOCK_FILE,'Open','Read','ReadWrite'); [Console]::WriteLine('locked'); [Console]::ReadLine() | Out-Null; $f.Dispose()"],{env,windowsHide:true});
    await whileLocked(child,async()=>{
      await assert.rejects(engine.deleteConversation(id));
      const whileLocked = engine.getConversation(id);
      assert.ok('versions' in whileLocked && Array.isArray(whileLocked.versions));
      assert.equal(whileLocked.versions.length, 2);
    });
  }
  await reopen();
  await engine.deleteConversation(id);
  assert.equal(store.getConversation(id), null);
  assert.ok(!fs.existsSync(dir));
  assert.deepEqual(fs.readdirSync(join(runtime, 'chat/delete-recovery')), []);
});

/** An early exit used to leave once(stdout, 'data') pending until the test timeout.
 * Consume whole lines, bound both phases and always release our own process. */
async function whileLocked(child:import('node:child_process').ChildProcessWithoutNullStreams, check:()=>Promise<void>) {
  const lines=createInterface({input:child.stdout});
  const exit=once(child,'close');
  const timeout=setTimeout(()=>child.kill(),3000);
  child.stdin.on('error',()=>{}); // EPIPE on an early exit is reported by close.
  try {
    const line=await Promise.race([once(lines,'line'),exit.then(()=>{throw Error('lock helper exited before ready');})]);
    assert.equal(line[0],'locked');
    await check();
  } finally {
    lines.close();
    child.stdin.end('\n');
    try {
      const [code]=await exit;
      assert.equal(code,0,'lock helper failed or timed out');
    } finally { clearTimeout(timeout); }
  }
}
test('a silent early exit cannot hang the lock handshake',async()=>{
  await assert.rejects(whileLocked(spawn(process.execPath,['-e','process.exit(0)'],{windowsHide:true}),
    async()=>assert.fail('unlocked check')),/exited before ready/);
});
