/** Two processes on one runtime: SQLite WAL survives concurrent writers, and the engine lock refuses a second engine. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { acquireRuntimeLock, lockFile } from '../../src/chat/runtime-lock.ts';
import { tmpRoot } from '../helpers/platform.ts';

mkdirSync(tmpRoot, { recursive: true });
const temp = mkdtempSync(join(tmpRoot, 'harness-lock-'));
after(() => rmSync(temp, { recursive: true, force: true }));
const src = (p: string) => pathToFileURL(join(import.meta.dirname, '..', '..', 'src', p)).href;

function child(script: string, args: string[] = []) {
  const file = join(temp, `child-${Math.random().toString(36).slice(2)}.ts`);
  writeFileSync(file, script);
  const proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', file, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  proc.stdout.on('data', (d) => { out += d; });
  proc.stderr.on('data', (d) => { out += d; });
  const exited = new Promise<number | null>((resolve) => proc.on('exit', (code) => resolve(code)));
  const waitFor = async (text: string) => { for (let i = 0; i < 300 && !out.includes(text); i++) await new Promise((r) => setTimeout(r, 50)); assert.ok(out.includes(text), out); };
  return { proc, exited, waitFor, output: () => out };
}

test('two processes writing the same chat.sqlite in WAL mode keep every row and pass integrity_check', async () => {
  const runtime = join(temp, 'sqlite');
  mkdirSync(runtime, { recursive: true });
  const script = `
    import { openChatStore } from ${JSON.stringify(src('chat/store.ts'))};
    const [runtime, tag] = process.argv.slice(2);
    console.log('READY');
    process.stdin.resume();
    await new Promise(resolve => process.stdin.once('end', resolve));
    const store = openChatStore(runtime);
    for (let i = 0; i < 150; i++) {
      store.saveTurn({ id: tag + '-' + i, conversationId: 'c-' + tag, userText: 'x'.repeat(200), attachments: [], modelId: null, status: 'done', blocks: [], usage: null, startedAt: new Date().toISOString(), endedAt: null, undone: false });
      store.setState('k-' + tag, i);
    }
    store.db.close();
    console.log('DONE');
  `;
  const a = child(script, [runtime, 'a']);
  const b = child(script, [runtime, 'b']);
  try {
    await Promise.all([a.waitFor('READY'), b.waitFor('READY')]);
  } finally {
    a.proc.stdin.end();
    b.proc.stdin.end();
  }
  assert.deepEqual(await Promise.all([a.exited, b.exited]), [0, 0], a.output() + b.output());
  const db = new DatabaseSync(join(runtime, 'chat', 'chat.sqlite'));
  try {
    assert.equal((db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode, 'wal');
    assert.equal((db.prepare('SELECT count(*) AS n FROM turns').get() as { n: number }).n, 300);
    assert.equal(db.prepare('SELECT count(*) AS n FROM chat_fts').get()?.n, 300);
    assert.equal(db.prepare('SELECT count(DISTINCT turn_id) AS n FROM chat_fts').get()?.n, 300);
    db.exec("INSERT INTO chat_fts(chat_fts) VALUES ('integrity-check')");
    assert.equal((db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check, 'ok');
  } finally { db.close(); }
});

test('a second process cannot take the engine lock while the first is alive, and takes over once it exits', async () => {
  const runtime = join(temp, 'lock');
  const holder = child(`
    import { acquireRuntimeLock } from ${JSON.stringify(src('chat/runtime-lock.ts'))};
    acquireRuntimeLock(process.argv[2]);
    console.log('LOCKED');
    process.stdin.resume();
    process.stdin.on('end', () => process.exit(0));
  `, [runtime]);
  await holder.waitFor('LOCKED');
  assert.throws(() => acquireRuntimeLock(runtime), (error: Error) => {
    assert.match(error.message, new RegExp(`另一个执衡进程（pid ${holder.proc.pid}`));
    assert.match(error.message, /请先退出另一个/);
    return true;
  });
  holder.proc.kill();
  await holder.exited;
  const lock = acquireRuntimeLock(runtime);
  const again = acquireRuntimeLock(runtime);
  again.release();
  lock.release();
  assert.equal(existsSync(lockFile(runtime)), false, 'the last release removes the lock file');
});

test('a lock left by a crashed process is replaced', () => {
  const runtime = join(temp, 'stale');
  mkdirSync(join(runtime, 'chat'), { recursive: true });
  writeFileSync(lockFile(runtime), JSON.stringify({ pid: 2_147_483_000, host: hostname(), startedAt: '', runtime }));
  const lock = acquireRuntimeLock(runtime);
  lock.release();
});
