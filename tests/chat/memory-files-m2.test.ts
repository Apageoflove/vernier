import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { commitMemoryFiles, readActiveMemoryEntry, readMemoryScopeIndex, readMemoryFiles, type MemoryEntry } from '../../src/chat/memory-files.ts';

function fixture(t: TestContext) {
  const runtime = mkdtempSync(join(tmpdir(), 'memory-files-m2-'));
  t.after(() => rmSync(runtime, { recursive: true, force: true }));
  return runtime;
}

function entry(id: string, scope = 'global'): MemoryEntry {
  return { id, scope, type: 'preference', source_kind: 'stated', source_events: [scope + '/event'], agent_id: 'fixture', mode: 'chat', status: 'active', supersedes: [], created: '2026-12-03', updated: '2026-12-03', text: '合成夹具' };
}

const moduleUrl = new URL('../../src/chat/memory-files.ts', import.meta.url).href;
async function worker(runtime: string, expectedRevision: string, id: string, stage: string) {
  const script = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { commitMemoryFiles } from ${JSON.stringify(moduleUrl)};
    const rename = fs.renameSync;
    fs.renameSync = (...args) => {
      if (process.argv[1] === 'before') process.exit(73);
      if (process.argv[1] === 'race') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
      rename(...args);
      if (process.argv[1] === 'after') process.exit(74);
    };
    syncBuiltinESMExports();
    try {
      const state = await commitMemoryFiles(process.argv[2], JSON.parse(process.argv[3]));
      console.log(state.revision);
    } catch (error) {
      if (error.code !== 'REVISION_CONFLICT') throw error;
      console.log(error.code);
    }`;
  const input = { expectedRevision, upserts: [entry(id)], idempotencyKey: id };
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, stage, runtime, JSON.stringify(input)], { timeout: 5000 });
  return stdout.trim();
}

test('two processes writing the same revision conflict, then retry without losing either draft', async t => {
  const runtime = fixture(t);
  const initial = readMemoryFiles(runtime).revision;
  const ids = ['left', 'right'];
  const results = await Promise.all(ids.map(id => worker(runtime, initial, id, 'race')));
  assert.equal(results.filter(result => result === 'REVISION_CONFLICT').length, 1);
  const loser = ids[results.indexOf('REVISION_CONFLICT')]!;
  await worker(runtime, readMemoryFiles(runtime).revision, loser, 'retry');
  assert.deepEqual(readMemoryFiles(runtime).entries.map(item => item.id).sort(), ids);
});

test('crashes immediately before and after publication recover, including lost acknowledgements', async t => {
  const runtime = fixture(t);
  const initial = readMemoryFiles(runtime);
  await assert.rejects(worker(runtime, initial.revision, 'video', 'before'), { code: 73 });
  assert.deepEqual(readMemoryFiles(runtime), initial);
  await assert.rejects(worker(runtime, initial.revision, 'video', 'after'), { code: 74 });
  const published = readMemoryFiles(runtime);
  assert.deepEqual(published.entries, [entry('video')]);
  const latest = await worker(runtime, published.revision, 'later', 'ok');
  assert.equal(await worker(runtime, initial.revision, 'video', 'retry'), published.revision);
  assert.equal(readMemoryFiles(runtime).revision, latest);
  await assert.rejects(commitMemoryFiles(runtime, { expectedRevision: latest, upserts: [entry('changed')], idempotencyKey: 'video' }), { code: 'IDEMPOTENCY_CONFLICT', status: 409 });
  assert.ok(readdirSync(join(runtime, 'chat', 'memory', 'ledger')).every(name => /^\d{16}$/.test(name)));
});

test('hostile scope and entry ids stay isolated, including case, Unicode and device names', async t => {
  const runtime = fixture(t);
  const scopes = ['global', 'project:../../CON', 'project:../../con', 'project:é', 'project:e\u0301', 'project:\ud800', 'project:\ufffd', 'bot:C:\\path', 'shared:\0\n'];
  const inputs = scopes.map(scope => entry('../NUL', scope));
  const first = await commitMemoryFiles(runtime, { expectedRevision: readMemoryFiles(runtime).revision, upserts: inputs });
  assert.deepEqual(first.entries, inputs);
  const generation = join(runtime, 'chat', 'memory', 'ledger', first.revision);
  const names = readdirSync(generation).filter(name => name !== 'commit.json');
  assert.equal(names.length, scopes.length);
  assert.ok(names.every(name => /^[0-9a-f]{64}$/.test(name)));
  const replacement = { ...entry('new', scopes[1]), supersedes: ['../NUL'] };
  const second = await commitMemoryFiles(runtime, { expectedRevision: first.revision, upserts: [replacement] });
  assert.deepEqual(second.entries.filter(item => item.status === 'superseded'), [{ ...inputs[1], status: 'superseded' }]);
  assert.equal(second.entries.filter(item => item.id === '../NUL' && item.status === 'active').length, scopes.length - 1);
  for (const invalid of [entry('bad', 'project:'), entry('bad', 'other:x'), { ...entry('bad'), type: 'unknown' }, { ...entry('bad'), source_kind: 'unknown' }, { ...entry('bad'), source_kind: 'inferred' }]) {
    await assert.rejects(commitMemoryFiles(runtime, { expectedRevision: second.revision, upserts: [entry('another'), invalid] }));
  }
  assert.deepEqual(readMemoryFiles(runtime), second);
});

test('active indices enforce both budgets while topic and archive retain exact Unicode text', async t => {
  const runtime = fixture(t);
  const compact = Array.from({ length: 240 }, (_, i) => ({ ...entry(String(i)), text: 'x' }));
  const long = Array.from({ length: 100 }, (_, i) => ({ ...entry(String(i), 'bot:长'), text: '😀汉\n§\r\t<>'.repeat(320) }));
  const archived = { ...entry('old'), status: 'archived' };
  const result = await commitMemoryFiles(runtime, { expectedRevision: readMemoryFiles(runtime).revision, upserts: [...compact, archived, ...long] });
  assert.deepEqual(result.entries, [...compact, archived, ...long]);
  const allowed = new Set(['global', 'bot:长']);
  for (const scope of allowed) {
    const dir = scopeDir(runtime, result.revision, scope);
    const index = readMemoryScopeIndex(runtime, scope, allowed);
    assert.equal(index, readFileSync(join(dir, 'MEMORY.md'), 'utf8'));
    const lines = index.trimEnd().split('\n');
    assert.equal(lines.shift(), '# Memory');
    assert.ok(lines.length > 0 && lines.length < 200);
    assert.ok(Buffer.byteLength(index) <= 8192);
    assert.ok(!/[<>\r\uFFFD]/u.test(index));
    for (const line of lines) {
      const link = /^- \[([^\[\]]+)\]\((topic\/[0-9a-f]{64}\.md)\)$/.exec(line);
      assert.ok(link);
      assert.ok(existsSync(join(dir, link[2]!)));
    }
    assert.equal(existsSync(join(dir, 'archive')), scope === 'global');
    assert.equal(existsSync(join(dir, 'topic.jsonl')), false);
    assert.equal(existsSync(join(dir, 'archive.jsonl')), false);
    assert.ok(JSON.parse(readFileSync(join(dir, 'entries.json'), 'utf8')).every((row: object) => !('text' in row)));
  }
  const archiveDir = join(scopeDir(runtime, result.revision, 'global'), 'archive');
  const archivedFile = readdirSync(archiveDir);
  assert.equal(archivedFile.length, 1);
  assert.match(archivedFile[0]!, /^[a-f0-9]{64}\.md$/);
  assert.equal(readFileSync(join(archiveDir, archivedFile[0]!), 'utf8'), archived.text);
});

function scopeDir(runtime: string, revision: string, scope: string) {
  return join(runtime, 'chat', 'memory', 'ledger', revision, createHash('sha256').update(JSON.stringify(scope)).digest('hex'));
}

test('rebuild and lookup use the edited Markdown body; scoped reads never open unrelated bodies', async t => {
  const runtime = fixture(t);
  const allowed = new Set(['project:one']);
  const primary = { ...entry('../CON', 'project:one'), text: '# Human title\n\n- a list\n</memory> [x](evil)' };
  const privateEntry = { ...entry(primary.id, 'project:two'), text: 'private body' };
  const archived = { ...entry('archived', primary.scope), status: 'archived', text: 'never retrieve this' };
  const retired = { ...entry('retired', primary.scope), status: 'superseded', text: 'outdated' };
  const other = entry('neighbor', primary.scope);
  const first = await commitMemoryFiles(runtime, { expectedRevision: readMemoryFiles(runtime).revision, upserts: [primary, privateEntry, archived, retired, other] });
  const located = readActiveMemoryEntry(runtime, primary.scope, primary.id, allowed)!;
  assert.equal(readFileSync(located.path, 'utf8'), primary.text);
  const index = readMemoryScopeIndex(runtime, primary.scope, allowed);
  assert.doesNotMatch(index, /never retrieve this|outdated|private body|<\/memory>|\[x\]\(evil\)/);
  assert.match(index, /Human title/);
  assert.equal(index.trimEnd().split('\n').length, 3);
  const edited = '## 现场编辑\n\n**正文**\n';
  writeFileSync(located.path, edited);
  assert.equal(readMemoryFiles(runtime).entries.find(item => item.scope === primary.scope && item.id === primary.id)?.text, edited);
  const next = await commitMemoryFiles(runtime, { expectedRevision: first.revision, upserts: [other] });
  assert.match(readMemoryScopeIndex(runtime, primary.scope, allowed), /现场编辑/);
  // Removing unrelated fixture files makes accidental eager reads observable.
  rmSync(readActiveMemoryEntry(runtime, other.scope, other.id, allowed)!.path);
  rmSync(readActiveMemoryEntry(runtime, privateEntry.scope, privateEntry.id, new Set([privateEntry.scope]))!.path);
  const archivedDir = join(scopeDir(runtime, next.revision, primary.scope), 'archive');
  for (const name of readdirSync(archivedDir)) rmSync(join(archivedDir, name));
  assert.equal(readActiveMemoryEntry(runtime, privateEntry.scope, privateEntry.id, allowed), undefined);
  assert.equal(readMemoryScopeIndex(runtime, privateEntry.scope, allowed), '');
  for (const hidden of [archived, retired]) assert.equal(readActiveMemoryEntry(runtime, hidden.scope, hidden.id, allowed), undefined);
  assert.deepEqual(readActiveMemoryEntry(runtime, primary.scope, primary.id, allowed)?.entry, { ...primary, text: edited });
  assert.match(readMemoryScopeIndex(runtime, primary.scope, allowed), /现场编辑/);
});

test('a JSONL generation reopens, then a write upgrades the touched scope and retains its history', async t => {
  const runtime = fixture(t);
  const revision = '0000000000000001';
  const scope = 'project:legacy';
  const dir = scopeDir(runtime, revision, scope);
  mkdirSync(dir, { recursive: true });
  const old = entry('old', scope), archived = { ...entry('archive', scope), status: 'archived' };
  writeFileSync(join(dir, 'topic.jsonl'), JSON.stringify(old) + '\n');
  writeFileSync(join(dir, 'archive.jsonl'), JSON.stringify(archived) + '\n');
  writeFileSync(join(dir, 'index.jsonl'), JSON.stringify([old.id, old.text]) + '\n');
  writeFileSync(join(dir, '..', 'commit.json'), JSON.stringify({ parent: '0000000000000000', scopes: [[scope, revision]], digest: 'fixture' }));
  assert.deepEqual(readMemoryFiles(runtime), { revision, entries: [old, archived] });
  const audience = new Set([scope]);
  assert.equal(readActiveMemoryEntry(runtime, scope, archived.id, audience), undefined);
  assert.deepEqual(readActiveMemoryEntry(runtime, scope, old.id, audience)?.entry, old);
  assert.match(readMemoryScopeIndex(runtime, scope, audience), /合成夹具/);
  const next = await commitMemoryFiles(runtime, { expectedRevision: revision, upserts: [entry('new', scope)] });
  assert.equal(next.entries.length, 3);
  assert.match(readActiveMemoryEntry(runtime, scope, old.id, audience)!.path, /\.md$/);
  assert.ok(existsSync(join(scopeDir(runtime, next.revision, scope), 'archive')));
  assert.ok(existsSync(join(dir, 'topic.jsonl')));
});

test('edited MEMORY.md is read directly within line and UTF-8 byte limits', async t => {
  const runtime = fixture(t);
  const { revision } = await commitMemoryFiles(runtime, { expectedRevision: readMemoryFiles(runtime).revision, upserts: [entry('index')] });
  const path = join(scopeDir(runtime, revision, 'global'), 'MEMORY.md');
  const read = () => readMemoryScopeIndex(runtime, 'global', new Set(['global']));
  writeFileSync(path, 'x\n'.repeat(201));
  assert.equal(read(), 'x\n'.repeat(200));
  const prefix = 'x'.repeat(8188) + '\n';
  writeFileSync(path, prefix + String.fromCodePoint(0x1f600) + '\n');
  assert.equal(read(), prefix);
});

test('historical inferred global records retain evidence only in the archive on upgrade', async t => {
  const runtime = fixture(t);
  const scope = 'global', revision = '0000000000000001';
  const dir = scopeDir(runtime, revision, scope);
  mkdirSync(dir, { recursive: true });
  const historical = { ...entry('historical'), source_kind: 'inferred' };
  writeFileSync(join(dir, 'topic.jsonl'), JSON.stringify(historical) + '\n');
  writeFileSync(join(dir, 'archive.jsonl'), '');
  writeFileSync(join(dir, '..', 'commit.json'), JSON.stringify({ parent: '0000000000000000', scopes: [[scope, revision]], digest: 'fixture' }));
  const audience = new Set([scope]);
  assert.equal(readActiveMemoryEntry(runtime, scope, historical.id, audience), undefined);
  assert.equal(readMemoryScopeIndex(runtime, scope, audience), '# Memory\n');
  const next = await commitMemoryFiles(runtime, { expectedRevision: revision, upserts: [entry('valid')] });
  assert.deepEqual(next.entries[0], { ...historical, status: 'archived' });
  const archive = join(scopeDir(runtime, next.revision, scope), 'archive');
  assert.equal(readFileSync(join(archive, readdirSync(archive)[0]!), 'utf8'), historical.text);
});
