/** Exercise persistent libraries and untrusted originals without a model, network or desktop shell. */
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { linkSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import { tmpRoot } from '../helpers/platform.ts';
import { openKnowledge, type KnowledgeContext } from '../../src/chat/knowledge.ts';

const owner: KnowledgeContext = { ownerId: 'owner', management: true };
const guest: KnowledgeContext = { ownerId: 'guest' };

/** Use the actual SQLite store and a controlled clock, cleaning only the new fixture. */
function fixture(t: TestContext) {
  const runtime = mkdtempSync(join(tmpRoot, 'knowledge-originals-'));
  let now = 1_800_000_000_000;
  const stores: ReturnType<typeof openKnowledge>[] = [];
  /** Open another connection to verify persistence and cross-connection revocation. */
  function reopen() {
    const store = openKnowledge(runtime, { embedder: null, clock: () => now });
    stores.push(store);
    return store;
  }
  t.after(async () => {
    for (const store of stores) await store.close();
    assert.equal(dirname(resolve(runtime)), resolve(tmpRoot));
    rmSync(runtime, { recursive: true, force: true });
  });
  return { runtime, store: reopen(), reopen, advance: (ms: number) => { now += ms; } };
}

test('empty library has a persistent ID, an ACL and a revision independent of the first file', async t => {
  const { store, reopen } = fixture(t);
  const lib = store.createLibrary(owner, { name: ' 规范 ' });
  assert.equal(lib.name, '规范');
  assert.notEqual(lib.id, lib.name);
  assert.deepEqual(store.list(owner), []);
  assert.deepEqual(store.listLibraries(guest), []);
  assert.deepEqual(store.listLibraries({ ...owner, libraryIds: [] }), []);
  assert.throws(() => store.createLibrary(guest, { name: '新建' }), { code: 'forbidden' });
  assert.throws(() => store.createLibrary(owner, { name: ' ' }), { code: 'invalid-input' });
  assert.throws(() => store.createLibrary(owner, { name: '规范' }), { code: 'duplicate' });
  assert.throws(() => store.updateLibrary({ ...guest, management: true }, lib.id, { name: '占用' }), { code: 'not-found' });
  await store.close();
  const after = reopen();
  assert.deepEqual(after.listLibraries(owner), [lib]);
  const renamed = after.updateLibrary(owner, lib.id, { name: '规范 2', expectedRevision: 1 });
  assert.equal(renamed.id, lib.id);
  assert.equal(renamed.revision, 2);
  assert.throws(() => after.removeLibrary(owner, lib.id, 1), { code: 'conflict' });
  const doc = after.importDocument(owner, { libraryId: lib.id, filename: '规则.md', markdown: '# Example' }).document;
  assert.throws(() => after.removeLibrary(owner, lib.id, 2), { code: 'conflict' });
  after.remove(owner, doc.id);
  assert.equal(after.listLibraries(owner)[0]?.id, lib.id);
  after.removeLibrary(owner, lib.id, 2);
  assert.deepEqual(after.listLibraries(owner), []);
  assert.throws(() => after.importDocument(owner, { libraryId: lib.id, filename: '旧.md', markdown: 'old' }), { code: 'not-found' });
});

test('library revocation narrows search, previews and selection without changing legacy Markdown rules', async t => {
  const { store, reopen } = fixture(t);
  const model = { ...guest, purpose: 'model' as const, allowModelUse: true, projectId: 'p', sessionId: 's' };
  const lib = store.createLibrary(owner, { name: '指南', scope: { kind: 'shared', userIds: ['guest'] } });
  assert.equal(store.listLibraries(guest)[0]?.id, lib.id);
  assert.deepEqual(store.describeLibraries(model, [lib.id]).files, []);
  const doc = store.importDocument(owner, { libraryId: lib.id, filename: '指南.md', markdown: 'uniqueMarker' }).document;
  assert.throws(() => store.importDocument({ ...guest, management: true }, {
    libraryId: lib.id, filename: '注入.md', markdown: 'injected',
  }), { code: 'not-found' });
  const hit = (await store.search(guest, 'uniqueMarker')).hits[0]!;
  assert.equal(hit.documentId, doc.id);
  reopen().updateLibrary(owner, lib.id, { scope: { kind: 'private' } });
  assert.deepEqual(store.listLibraries(guest), []);
  assert.deepEqual(store.list(guest), []);
  assert.equal(store.preview(guest, doc.id), null);
  assert.equal(store.read(guest, hit), null);
  assert.deepEqual((await store.search(guest, 'uniqueMarker')).hits, []);
  assert.throws(() => store.describeLibraries(model, [lib.id]), { code: 'not-found' });
  store.importDocument(owner, { libraryId: 'legacy', filename: 'old.md', markdown: 'legacy' });
  assert.ok(store.listLibraries(owner).some(item => item.id === 'legacy' && !item.canManage));
  assert.deepEqual(store.listLibraries(guest), []);
});

test('original validation bounds input and renders only text, without interpreting untrusted links', async () => {
  const { inspectOriginal, previewBytes, MAX_PREVIEW_BYTES } = await import('../../src/chat/knowledge-originals.ts');
  for (const name of ['.', '..', '../outside', 'folder\\outside', 'C:note.txt', '\\\\server\\p', 'x\0.txt', 'a\u202eb.txt', 'nul.dat', 'CON', 'trailing.']) {
    assert.throws(() => inspectOriginal(name, Buffer.of(1)), { code: 'invalid-input' });
  }
  assert.throws(() => inspectOriginal('big.bin', Buffer.alloc(1024 * 1024 + 1)), { code: 'invalid-input' });
  assert.throws(() => inspectOriginal('x.md', Buffer.of(255)), { code: 'invalid-input' });
  const unknown = inspectOriginal('x.strange', Buffer.from('file:///other'));
  assert.equal(unknown.format, 'unknown');
  assert.equal(previewBytes(unknown.format, unknown.bytes).text, null);
  assert.equal(previewBytes('text', Buffer.of(255, 254)).text, null);
  const input = Buffer.from('<img src="file:///other">' + '🧪'.repeat(12000));
  const preview = previewBytes('text', input);
  assert.equal(preview.truncated, true);
  assert.ok(preview.text?.startsWith('<img src='));
  assert.ok(!preview.text!.includes('�'));
  assert.ok(Buffer.byteLength(preview.text!) <= MAX_PREVIEW_BYTES && MAX_PREVIEW_BYTES <= 16 * 1024);
});

test('opaque originals survive restart, rebuild, replacement and deletion with exact bytes and stable IDs', async t => {
  const { store, reopen, runtime } = fixture(t);
  const bytes = Buffer.from([0x00, 0xff, 0x80, 0x00, 0x0d, 0x0a, 0xed]);
  const lib = store.createLibrary(owner, { name: '资料' });
  const input = { filename: '陌生格式.blob', libraryId: lib.id, bytes };
  const { document: first } = store.importOriginal(owner, input);
  assert.equal(first.format, 'unknown');
  assert.equal(first.indexState, 'original-only');
  assert.equal(store.importOriginal(owner, input).document.id, first.id);
  assert.equal(store.preview(owner, first.id), null);
  assert.throws(() => store.update(owner, first.id, { markdown: 'oops' }), { code: 'invalid-input' });
  assert.throws(() => store.update(owner, first.id, { filename: 'oops.md' }), { code: 'invalid-input' });
  const ref = { documentId: first.id, version: 1 };
  assert.equal(store.previewOriginal(owner, ref)?.text, null);
  assert.equal(store.previewOriginal(owner, ref)?.byteLength, bytes.length);
  assert.equal(store.readOriginal(guest, ref), null);
  assert.equal(store.readOriginal(owner, { ...ref, version: 0 }), null);
  assert.equal(store.readOriginal(owner, { ...ref, documentId: '../dir' }), null);
  assert.equal(store.readOriginal({ ...owner, libraryIds: [] }, ref), null);
  await store.close();
  const second = reopen();
  assert.equal(second.list(owner)[0]?.id, first.id);
  assert.deepEqual(second.readOriginal(owner, ref)?.bytes, bytes);
  assert.deepEqual(second.rebuild(owner).sourceErrors, []);
  assert.deepEqual((await second.search(owner, '陌生格式')).hits, []);
  assert.deepEqual(second.readOriginal(owner, ref)?.bytes, bytes);
  const updated = second.replaceOriginal(owner, first.id, { filename: input.filename, bytes: Buffer.of(1, 2), expectedRevision: 1 });
  assert.equal(updated.id, first.id);
  assert.equal(updated.version, 2);
  assert.equal(second.readOriginal(owner, ref), null);
  const current = { ...ref, version: 2 };
  assert.deepEqual(second.readOriginal(owner, current)?.bytes, Buffer.of(1, 2));
  assert.throws(() => second.replaceOriginal(owner, first.id, { ...input, expectedRevision: 1 }), { code: 'conflict' });
  second.update(owner, first.id, { active: false });
  assert.equal(second.readOriginal(owner, current), null);
  second.remove(owner, first.id);
  assert.equal(second.readOriginal(owner, current), null);
  assert.deepEqual(readdirSync(join(runtime, 'knowledge', 'originals', first.id)), []);
});

test('Markdown via bytes retains the original source, indexed sections and live permission checks', async t => {
  const { store, reopen } = fixture(t);
  const bytes = Buffer.from('\uFEFF# Test\r\nmarker unique\r\n');
  const { document } = store.importOriginal(owner, { filename: 'test.md', bytes, scope: { kind: 'shared', userIds: ['guest'] } });
  const hit = (await store.search(guest, 'marker')).hits[0]!;
  assert.equal(hit.documentId, document.id);
  assert.deepEqual(store.readOriginal(guest, hit)?.bytes, bytes);
  assert.equal(store.preview(guest, document.id)?.markdown, bytes.toString());
  assert.equal(store.readOriginal({ ...guest, purpose: 'model', allowModelUse: false }, hit), null);
  reopen().update(owner, document.id, { scope: { kind: 'private' } });
  assert.equal(store.previewOriginal(guest, hit), null);
  assert.equal(store.readOriginal(guest, hit), null);
  store.update(owner, document.id, { markdown: 'v2' });
  assert.equal(store.readOriginal(owner, hit), null);
  assert.equal(store.previewOriginal(owner, { ...hit, version: 2 })?.text, 'v2');
});

test('a linked original cannot escape its store even when the external bytes match the hash', t => {
  const { store, runtime } = fixture(t);
  const bytes = Buffer.of(255, 0, 1);
  const { document } = store.importOriginal(owner, { filename: 'payload.bin', bytes });
  const path = join(runtime, 'knowledge', 'originals', document.id, '1.bin');
  const outside = join(runtime, 'outside.bin');
  writeFileSync(outside, bytes);
  unlinkSync(path);
  linkSync(outside, path);
  assert.throws(() => store.readOriginal(owner, { documentId: document.id, version: 1 }), { code: 'source-unavailable' });
  assert.equal(store.list(owner)[0]?.indexState, 'source-error');
  assert.deepEqual(store.rebuild(owner).sourceErrors, [document.id]);
  assert.deepEqual(readFileSync(outside), bytes);
});

test('directory junctions cannot redirect original reads or writes', t => {
  const { store, runtime } = fixture(t);
  const doc = store.importDocument(owner, { filename: 'entry.md', markdown: 'abc' }).document;
  const dir = join(runtime, 'knowledge', 'originals', doc.id);
  const outside = join(runtime, 'outside');
  renameSync(dir, outside);
  symlinkSync(outside, dir, 'junction');
  assert.throws(() => store.readOriginal(owner, { documentId: doc.id, version: 1 }), { code: 'source-unavailable' });
  assert.throws(() => store.update(owner, doc.id, { markdown: 'new' }));
  assert.deepEqual(readdirSync(outside), ['1.md']);
});

test('one-use original tickets are bound to the caller, exact revision, library and expiration time', t => {
  const { store, advance, reopen } = fixture(t);
  const lib = store.createLibrary(owner, { name: '共享', scope: { kind: 'shared', userIds: ['guest'] } });
  const { document } = store.importOriginal(owner, { filename: 'data.bin', bytes: Buffer.of(3), libraryId: lib.id });
  const ref = { documentId: document.id, version: 1 };
  const actor = { ...guest, projectId: 'p', sessionId: 's' };
  const issue = () => store.issueOriginalTicket(actor, ref)!;
  const ticket = issue();
  assert.equal(ticket.expiresAt, 1_800_000_060_000);
  assert.equal(store.redeemOriginalTicket({ ...actor, sessionId: 'other' }, ticket.token), null);
  assert.equal(store.redeemOriginalTicket({ ...actor, projectId: 'other' }, ticket.token), null);
  assert.equal(store.redeemOriginalTicket(owner, ticket.token), null);
  assert.deepEqual(store.redeemOriginalTicket(actor, ticket.token)?.bytes, Buffer.of(3));
  assert.equal(store.redeemOriginalTicket(actor, ticket.token), null);
  const expired = issue();
  advance(60_000);
  assert.equal(store.redeemOriginalTicket(actor, expired.token), null);
  const outdated = issue();
  store.update(owner, document.id, { active: false });
  assert.equal(store.issueOriginalTicket(actor, ref), null);
  store.update(owner, document.id, { active: true });
  assert.equal(store.redeemOriginalTicket(actor, outdated.token), null);
  const revoked = issue();
  reopen().updateLibrary(owner, lib.id, { scope: { kind: 'private' } });
  assert.equal(store.redeemOriginalTicket(actor, revoked.token), null);
  assert.equal(store.readOriginal(actor, ref), null);
  assert.equal(store.issueOriginalTicket(actor, ref), null);
  assert.equal(store.issueOriginalTicket(owner, { ...ref, version: 42 }), null);
});

test('originals HTTP action uses only host grants, canonical base64 and a version-bound download', async t => {
  const { knowledgeOriginalsAction } = await import('../../src/chat/knowledge-originals-http.ts');
  const { store } = fixture(t);
  const call = (op: string, fields = {}, actor = owner) => knowledgeOriginalsAction(store, actor, { op, ...fields });
  const lib = call('createLibrary', { name: '图片' }) as { id: string };
  const base64 = Buffer.from([0, 255, 44, 3]).toString('base64');
  const input = { libraryId: lib.id, filename: 'file.dat', base64 };
  assert.throws(() => call('import', { ...input, ownerId: 'override' }), { code: 'invalid-input' });
  assert.throws(() => call('import', input, guest), { code: 'forbidden' });
  for (const value of ['AA', 'AB==', 'A!A=', 'data:file;base64,AA==', 'A'.repeat(1_398_108)]) {
    assert.throws(() => call('import', { ...input, base64: value }), { code: 'invalid-input' });
  }
  const doc = (call('import', input) as { document: { id: string } }).document;
  const ref = { documentId: doc.id, version: 1 };
  assert.ok(JSON.stringify(call('list')).includes(lib.id));
  assert.ok(!JSON.stringify(call('list', {}, guest)).includes(doc.id));
  assert.throws(() => call('preview', ref, guest), { code: 'not-found' });
  assert.throws(() => call('preview', { documentId: doc.id }), { code: 'invalid-input' });
  assert.throws(() => call('preview', { ...ref, version: 2 }), { code: 'not-found' });
  assert.throws(() => call('preview', { ...ref, path: '../x' }), { code: 'invalid-input' });
  assert.ok(!JSON.stringify(call('preview', ref)).includes(base64));
  const { token } = call('ticket', ref) as { token: string };
  assert.equal((call('read', { token }) as { base64: string }).base64, base64);
  assert.throws(() => call('read', { token }), { code: 'not-found' });
  assert.throws(() => call('read', { token: 'file:///local' }), { code: 'not-found' });
  call('replace', { id: doc.id, filename: 'note.txt', base64: 'YWJj', expectedRevision: 1 });
  assert.throws(() => call('ticket', ref), { code: 'not-found' });
  assert.equal((call('preview', { ...ref, version: 2 }) as { text: string }).text, 'abc');
  call('updateLibrary', { id: lib.id, expectedRevision: 1, name: '改名' });
  assert.throws(() => call('removeLibrary', { id: lib.id, expectedRevision: 2 }), { code: 'conflict' });
  store.remove(owner, doc.id);
  assert.deepEqual(call('removeLibrary', { id: lib.id, expectedRevision: 2 }), { removed: true });
  assert.throws(() => call('invalid'), { code: 'invalid-input' });
});

test('workbench keeps links inert and clears pending previews when the host changes session', async t => {
  const { knowledgeOriginalsAction } = await import('../../src/chat/knowledge-originals-http.ts');
  const { store } = fixture(t);
  const lib = store.createLibrary(owner, { name: '保留栏目' });
  const text = '<a href="file:///outside">link</a>[跳转](javascript:alert(1))';
  store.importOriginal(owner, { filename: 'links.txt', libraryId: lib.id, bytes: Buffer.from(text) });

  /** Only the workbench helper and text nodes are available, never an HTML parser. */
  class NodeStub {
    tag: string;
    children: NodeStub[] = [];
    textContent = '';
    value = '';
    onclick?: () => Promise<void>;
    onchange?: (event: unknown) => Promise<void>;
    /** Model H.h's safe text and event assignments. */
    constructor(tag: string, props: Record<string, unknown> = {}, ...children: NodeStub[]) {
      this.tag = tag;
      Object.assign(this, props);
      this.textContent = String(props.text ?? '');
      this.append(...children);
    }
    /** Ignore optional false/undefined children as the production helper does. */
    append(...children: NodeStub[]) { this.children.push(...children.flat(Infinity).filter(Boolean)); }
    /** Discard the previous context's rows and previews. */
    replaceChildren(...children: NodeStub[]) { this.children = []; this.append(...children); }
    /** Flatten the rendered tree for text and tag assertions. */
    walk(): NodeStub[] { return [this, ...this.children.flatMap(item => item.walk())]; }
  }
  const host = new NodeStub('div');
  let sessionId = 's';
  let saved: Blob | undefined, filename: string | undefined;
  const H = {
    h: (tag: string, props: Record<string, unknown>, ...kids: NodeStub[]) => {
      if (tag === 'a') {
        assert.equal(props.href, 'blob:test');
        return { click: () => { filename = String(props.download); } };
      }
      return new NodeStub(tag, props, ...kids);
    },
    api: { knowledge: async (action: string, body: Record<string, unknown>) => {
      assert.equal(action, 'originals');
      return knowledgeOriginalsAction(store, { ...owner, sessionId }, body);
    } },
    knowledgeOriginals: undefined as unknown as { mount: (host: NodeStub, options: unknown) => { refresh(): Promise<void>; clear(): void } },
  };
  const script = readFileSync(new URL('../../workbench/knowledge-originals.js', import.meta.url), 'utf8');
  runInNewContext(script, { window: { H }, btoa, atob, Blob, Uint8Array,
    URL: { createObjectURL(blob: Blob) { saved = blob; return 'blob:test'; }, revokeObjectURL() {} },
    setTimeout: (fn: () => void) => fn() });
  const panel = H.knowledgeOriginals.mount(host, { context: () => ({ sessionId }), report: (message: string) => assert.ok(!message, message) });
  await panel.refresh();
  const find = (label: string) => host.walk().find(item => item.textContent === label);
  assert.ok(find('保留栏目'));
  await find('预览')!.onclick!();
  assert.ok(find(text));
  assert.ok(!host.walk().some(item => ['a', 'iframe', 'img', 'object'].includes(item.tag)));
  const binary = Buffer.from(Array.from({ length: 16385 }, (_, index) => index % 256));
  const upload = host.walk().find(item => item.tag === 'input' && item.onchange)!;
  await upload.onchange!({ target: { files: [new File([binary], 'all-bytes.bin')] } });
  assert.ok(find('all-bytes.bin'));
  const row = host.walk().find(item => item.children.some(child => child.textContent === 'all-bytes.bin'))!;
  await row.walk().find(item => item.textContent === '下载原件')!.onclick!();
  assert.equal(filename, 'all-bytes.bin');
  assert.equal(saved?.type, 'application/octet-stream');
  assert.deepEqual(Buffer.from(await saved!.arrayBuffer()), binary);
  const pending = find('预览')!.onclick!();
  sessionId = 'another';
  panel.clear();
  await pending;
  assert.equal(host.children.length, 0);
});

test('a damaged catalog cannot send original cleanup into a different directory', t => {
  const { store, runtime } = fixture(t);
  const { document } = store.importOriginal(owner, { filename: 'keep.dat', bytes: Buffer.of(7) });
  const db = new DatabaseSync(join(runtime, 'knowledge', 'catalog.sqlite'));
  const badId = '../other';
  try { db.prepare('UPDATE documents SET id=? WHERE id=?').run(badId, document.id); }
  finally { db.close(); }
  const other = join(runtime, 'knowledge', 'other');
  renameSync(join(runtime, 'knowledge', 'originals', document.id), other);
  assert.throws(() => store.remove(owner, badId), { code: 'not-found' });
  assert.deepEqual(readFileSync(join(other, '1.bin')), Buffer.of(7));
});
