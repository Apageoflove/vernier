/** Offline pre/post measurements against an unchanged synthetic corpus, including misses. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Socket } from 'node:net';
import { tmpRoot } from '../helpers/platform.ts';
import { openKnowledge } from '../../src/chat/knowledge.ts';
import { commitMemoryFiles, readMemoryFiles } from '../../src/chat/memory-files.ts';
import { closeMemoryIndexMonitor } from '../../src/chat/memory-index-watch.ts';
import { searchMemoryAsync } from '../../src/chat/memory-index.ts';
import { createMemoryRetrieval,createSemanticMemoryAdapter } from '../../src/chat/memory-retrieval.ts';
import { createLocalKnowledgeEmbedder } from '../../src/chat/knowledge-vector.ts';
import { documents, notes, questions } from '../../scripts/semantic-lift-fixtures.mjs';

test('offline synthetic top1 and rejection probes retain every failure', async t => {
  const root = mkdtempSync(join(tmpRoot, 'semantic-lift-'));
  const owner = { ownerId: 'author', management: true, projectId: 'fixture' };
  const reader = { ownerId: 'reader', projectId: 'fixture' };
  let attempts = 0;
  /** Block HTTP and raw outbound connections even during encoder initialization. */
  function blocked(): never { attempts++; throw Error('offline only'); }
  t.mock.method(globalThis, 'fetch', blocked);
  t.mock.method(Socket.prototype, 'connect', blocked);
  const embedder = createLocalKnowledgeEmbedder(root);
  const store = openKnowledge(root,{embedder});
  const retrieval = createMemoryRetrieval(createSemanticMemoryAdapter(embedder));
  t.after(async () => {
    await store.close();
    await closeMemoryIndexMonitor(root);
    rmSync(root, {recursive:true, force:true});
  });
  const results: Record<string, {passed:number; total:number}> = {};
  const failures: unknown[] = [];
  /** Count a miss as a miss even if a different source has a similar name. */
  function score(group:string, query:string, expected:string|null, found:string|null) {
    const row = results[group] ??= {passed:0,total:0};
    row.total++;
    if (expected === found) row.passed++;
    else failures.push({group,query,expected,found});
  }
  const scope = 'project:fixture';
  await commitMemoryFiles(root, { expectedRevision:readMemoryFiles(root).revision,
    upserts: notes.map(([id,text]) => ({id,text,scope,status:'active',type:'fact',source_kind:'stated',
      agent_id:'fixture',mode:'code',created:'2026-01-01',updated:'2026-01-01',source_events:[],supersedes:[]})) });
  for (const [id,,rewrite,cross,absent] of notes) {
    for (const [group,query] of [['ticket',id],['rewrite',rewrite],['bilingual',cross],['empty',absent]]) {
      const [hit] = await searchMemoryAsync(root,[scope],query,8,{retrieval});
      assert.equal(retrieval.status().degraded,false);
      score('memory/'+group,query,group === 'empty' ? null : id,hit?.id ?? null);
    }
  }
  for (const [filename,markdown] of documents) store.importDocument(owner,{filename,markdown});
  assert.equal((await store.index(reader,32)).indexed,documents.length);
  for (const [group,query,expected] of questions) {
    const {hits,status} = await store.search(reader,query);
    assert.equal(status.degraded,false);
    const first = hits[0];
    if (first) assert.ok(store.read(reader,first));
    score('knowledge/'+group,query,expected,first?.filename ?? null);
  }
  t.diagnostic(JSON.stringify({results,failures,attempts}));
  assert.equal(attempts,0);
  assert.equal(failures.length,0);
});
