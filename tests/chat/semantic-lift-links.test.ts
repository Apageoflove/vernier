/** A bounded path can resolve complementary evidence, but never grant a new library or a stale version. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpRoot } from '../helpers/platform.ts';
import { openKnowledge } from '../../src/chat/knowledge.ts';
import { documents } from '../../scripts/semantic-lift-fixtures.mjs';

test('two-hop ranking favors the supporting section and checks every edge after a revocation',async t=>{
  const runtime = mkdtempSync(join(tmpRoot,'links-'));
  const store = openKnowledge(runtime,{embedder:null});
  t.after(async()=>{await store.close();rmSync(runtime,{recursive:true,force:true});});
  const owner = {ownerId:'fixture',management:true,projectId:'fixture'};
  const reader = {ownerId:'reader',projectId:'fixture'};
  const docs = documents.slice(4,8).map(([filename,markdown])=>store.importDocument(owner,{filename,markdown}).document);
  const query = 'Satellite launch countdown approval';
  const {hits} = await store.search(reader,query);
  assert.equal(hits[0]?.filename,'safety.md');
  assert.equal(store.read(reader,hits[0]!)?.text,documents[6]![1]);
  assert.ok(hits.every(h=>h.filename!=='handoff.md'));
  assert.deepEqual((await store.search({...reader,libraryIds:[]},query)).hits,[]);
  const entry = (await store.search(reader,'Satellite launch')).hits[0]!;
  assert.deepEqual(entry.related.filter(r=>r.relation==='reference').map(r=>r.filename),['handoff.md']);
  store.update(owner,docs[1]!.id,{active:false});
  assert.notEqual((await store.search(reader,query)).hits[0]?.filename,'safety.md');
  store.update(owner,docs[2]!.id,{active:false});
  assert.equal(store.read(reader,hits[0]!),null);
  assert.ok((await store.search(reader,query)).hits.every(h=>h.filename!=='safety.md'));
});
