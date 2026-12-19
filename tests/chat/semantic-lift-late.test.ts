/** Late pooling must locate the actual source span and cannot retain withdrawn evidence. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpRoot } from '../helpers/platform.ts';
import { openKnowledge } from '../../src/chat/knowledge.ts';
import { createLocalKnowledgeEmbedder, type KnowledgeEmbedder } from '../../src/chat/knowledge-vector.ts';
import { documents } from '../../scripts/semantic-lift-fixtures.mjs';

const owner = {ownerId:'fixture',management:true,projectId:'fixture'};
const reader = {ownerId:'reader',projectId:'fixture'};

test('bounded local late pooling uses contextual token rows and preserves UTF-16 source offsets',async t=>{
  const runtime = mkdtempSync(join(tmpRoot,'late-vector-'));
  const encoder = createLocalKnowledgeEmbedder(runtime);
  const store = openKnowledge(runtime,{embedder:encoder});
  t.after(async()=>{await store.close();rmSync(runtime,{recursive:true,force:true});});
  const markdown = documents.at(-1)![1];
  assert.equal(typeof encoder.lateChunks,'function');
  const chunks = await encoder.lateChunks!('😀\r\n'+markdown,['Training']);
  assert.ok(chunks.length > 1 && chunks.length <= 8);
  assert.ok(chunks.every(chunk=>Math.abs(Math.hypot(...chunk.vector)-1)<0.0001));
  assert.match(('😀\r\n'+markdown).slice(chunks.at(-1)!.start,chunks.at(-1)!.end),/sonar ranging/);
  store.importDocument(owner,{filename:'long.md',markdown});
  const {hits} = await store.search(reader,'How do submarines navigate underwater?');
  assert.ok(hits[0]?.evidence);
  assert.match(hits[0].snippet,/sonar ranging/);
  assert.match(markdown.slice(hits[0].evidence.startOffset,hits[0].evidence.endOffset),/sonar ranging/);
  assert.equal(store.read(reader,hits[0])?.text,markdown);
});

test('four-candidate cap and post-inference ACL check apply even when an encoder returns high scores',async t=>{
  const runtime = mkdtempSync(join(tmpRoot,'late-acl-'));
  let calls = 0;
  const vector = Float32Array.of(1,0);
  const model: KnowledgeEmbedder = {id:'fixture',dimensions:2,minSimilarity:0.8,
    async embed(texts){return texts.map(()=>vector);},
    async lateChunks(text){
      if (++calls===1) for (const id of ids) store.update(owner,id,{active:false});
      return [{start:0,end:text.length,vector}];
    }};
  const store = openKnowledge(runtime,{embedder:model});
  t.after(async()=>{await store.close();rmSync(runtime,{recursive:true,force:true});});
  const ids = Array.from({length:6},(_,i)=>store.importDocument(owner,{filename:i+'.md',
    markdown:'Cloud cover. '.repeat(24)+'Amber sunrise '+i}).document.id);
  const {hits} = await store.search(reader,'amber sunrise');
  assert.ok(calls > 0 && calls <= 4);
  assert.deepEqual(hits,[]);
});
