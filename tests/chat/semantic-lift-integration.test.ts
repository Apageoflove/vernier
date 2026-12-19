/** Integration uses one local encoder and reevaluates tool grants after every asynchronous boundary. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpRoot } from '../helpers/platform.ts';
import { createKnowledgeIntegration } from '../../src/chat/rag-integration.ts';
import { openChatStore } from '../../src/chat/store.ts';
import { createMemoryRetrieval } from '../../src/chat/memory-retrieval.ts';
import { commitMemoryFiles, readMemoryFiles } from '../../src/chat/memory-files.ts';
import { closeMemoryIndexMonitor } from '../../src/chat/memory-index-watch.ts';
import { searchMemory } from '../../src/chat/memory-index.ts';
import * as runtimeTools from '../../src/chat/memory-runtime.ts';

test('integration exposes a local memory adapter and a prewarm hook for synchronous prompts',async t=>{
  const runtime = mkdtempSync(join(tmpRoot,'semantic-host-'));
  const chat = openChatStore(runtime);
  const knowledge = createKnowledgeIntegration(runtime,chat);
  t.after(async()=>{await knowledge.service.close(); chat.db.close(); await closeMemoryIndexMonitor(runtime); rmSync(runtime,{recursive:true,force:true});});
  assert.equal(typeof knowledge.memoryAdapter?.prepare,'function');
  const host = {agentId:'coding',mode:'coding',projectId:'sample',sharedScopes:[]};
  const text = '商品退货退款必须在签收后七天内申请，原路返款。';
  const scope = 'project:sample';
  await commitMemoryFiles(runtime,{expectedRevision:readMemoryFiles(runtime).revision,upserts:[{
    scope,id:'refund',text,status:'active',type:'fact',source_kind:'stated',source_events:[],agent_id:'coding',
    mode:'coding',created:'2026-01-01',updated:'2026-01-01',supersedes:[]}]});
  const query = 'What is the refund deadline for returned purchases?';
  const retrieval = createMemoryRetrieval(knowledge.memoryAdapter);
  await runtimeTools.preparePinnedMemory(runtime,host,query,retrieval);
  assert.deepEqual(searchMemory(runtime,[scope],query,8,{retrieval}).map(n=>n.text),[text]);
  const search = runtimeTools.memoryReadTools(runtime,()=>host,undefined,retrieval)[0]!;
  const hits = await search.execute('one',{query},undefined,undefined,undefined as never);
  assert.match(JSON.stringify(hits),/七天/);
  let active = true;
  const revoked = createMemoryRetrieval({rank:()=>[0], async prepare(){ active = false; }});
  const restricted = runtimeTools.memoryReadTools(runtime,()=>active ? host : null,undefined,revoked)[0]!;
  const result = await restricted.execute('two',{query},undefined,undefined,undefined as never);
  assert.deepEqual(result.content,[{type:'text',text:'[]'}]);
});
