import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createChatHttp, type ChatHttpContext, type MemoryPatch } from '../../src/chat/http.ts';

test('raw GET returns the displayed revision and PUT and POST reject obsolete drafts', async () => {
  let content = { revision: 'r1', memory: 'original', user: '' };
  let writes = 0;
  const http = createChatHttp({
    bus: { since: () => [] }, skills: { list: () => [] },
    memory: {
      read: () => content,
      write(patch: MemoryPatch) {
        if (patch.expectedRevision !== content.revision) throw Object.assign(new Error('conflict'), { status: 409 });
        writes++;
        content = { ...content, memory: patch.memory ?? content.memory, revision: `r${writes + 1}` };
        return content;
      },
    },
  } as unknown as ChatHttpContext);
  async function request(method: string, body = {}) {
    let result: unknown;
    await http.handle('/api/chat/memory', { method } as never, {} as never, {
      readJson: async () => body, send: async value => { result = value; },
      // This in-process memory request has no HTTP headers to send.
      securityHeaders() {},
      call: async operation => operation(), fail: (status, message) => { throw Object.assign(new Error(message), { status }); },
    });
    return result;
  }
  try {
    assert.deepEqual(await request('GET'), { ...content, skills: [] });
    const draft = { expectedRevision: 'r1', memory: 'updated' };
    assert.deepEqual(await request('PUT', draft), { revision: 'r2', memory: 'updated', user: '', skills: [] });
    for (const method of ['PUT', 'POST']) {
      await assert.rejects(request(method, draft), { status: 409 });
      await assert.rejects(request(method, { memory: 'blind overwrite' }), { status: 400 });
    }
    assert.equal(writes, 1);
  } finally { http.close(); }
});


test('independent editors of one revision cannot both replace the files', async t => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { join } = await import('node:path');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpRoot } = await import('../helpers/platform.ts');
  const { readMemoryDraft } = await import('../../src/chat/memory.ts');
  const runtime = mkdtempSync(join(tmpRoot, 'raw-cas-'));
  t.after(() => rmSync(runtime, {recursive:true, force:true}));
  const script = `import {writeMemoryDraft} from ${JSON.stringify(new URL('../../src/chat/memory.ts', import.meta.url).href)};
    const [dir,expectedRevision,memory] = process.argv.slice(1);
    try {await writeMemoryDraft(dir,{expectedRevision,memory}); console.log('saved');}
    catch(e) {if(e.status !== 409) throw e; console.log('conflict');}`;
  const revision = readMemoryDraft(runtime).revision;
  const results = await Promise.all(['first','second'].map(text => promisify(execFile)(process.execPath,
    ['--input-type=module','-e',script,runtime,revision,text])));
  assert.deepEqual(results.map(r => r.stdout.trim()).sort(), ['conflict','saved']);
  assert.equal(readMemoryDraft(runtime).memory, ['first','second'][results.findIndex(r => r.stdout.trim() === 'saved')]);
});

test('migration, import and undo keep unattributed text owner-only', async t => {
  const { join } = await import('node:path');
  const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpRoot } = await import('../helpers/platform.ts');
  const { entryHash, memoryDir, migrateLegacyMemory, readMemoryDraft, undoMemory } = await import('../../src/chat/memory.ts');
  const { readMemoryFiles } = await import('../../src/chat/memory-files.ts');
  const { applyImport } = await import('../../src/chat/memory-import.ts');
  const runtime = mkdtempSync(join(tmpRoot, 'legacy-scope-'));
  t.after(() => rmSync(runtime, {recursive:true,force:true}));
  const dir = memoryDir(runtime), project = join(runtime,'synthetic-project');
  mkdirSync(dir, {recursive:true});
  writeFileSync(join(dir,'USER.md'), 'unknown\n§\nknown\n§\nbot-private');
  const at = new Date().toISOString();
  const meta = (conversationId: string) => ({source:'model', at, project, conversationId});
  writeFileSync(join(dir,'meta.json'), JSON.stringify({version:1,entries:{[entryHash('known')]:meta('c'),[entryHash('bot-private')]:meta('b')}}));
  await migrateLegacyMemory(runtime, id => ({project,origin:id === 'c' ? 'user' : 'bot:synthetic'}));
  const active = () => readMemoryFiles(runtime).entries.filter(row => row.status === 'active').map(row => [row.scope,row.text]);
  assert.deepEqual(active(), [[`project:${project}`,'known']]);
  await applyImport(runtime, [{target:'user',text:'imported',sourcePath:join(runtime,'fixture.md')}]);
  assert.match(readMemoryDraft(runtime).user, /imported/);
  assert.deepEqual(active(), [[`project:${project}`,'known']]);
  await undoMemory(runtime,'user');
  assert.doesNotMatch(readMemoryDraft(runtime).user, /imported/);
  assert.deepEqual(active(), [[`project:${project}`,'known']]);
});
