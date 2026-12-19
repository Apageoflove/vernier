import {test} from 'node:test';
import {mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {tmpRoot} from '../helpers/platform.ts';
import {createEventBus,openChatStore} from '../../src/chat/store.ts';
test('cold recovery reuses verified rows, repairs same-size index corruption and consumes compaction once',t=>{
 const runtime=mkdtempSync(join(tmpRoot,'journal-proof-'));
 const {db}=openChatStore(runtime);t.after(()=>db.close());
 const bus=createEventBus({runtime,db});
 bus.emit({type:'compaction_start',conversationId:'a',payload:{compactionId:'one'}} as never);
 db.exec("UPDATE journal_sources SET session_id='b'");
 const recovered=createEventBus({runtime,db});
 assert.equal(db.prepare('SELECT session_id FROM journal_sources').get()?.session_id,'a');
 assert.equal(recovered.takeCompactionLog?.(runtime)?.get('a')?.length,1);
 assert.equal(recovered.takeCompactionLog?.(runtime),undefined);
 const changes=()=>db.prepare('SELECT total_changes() n').get()?.n;
 const before=changes();createEventBus({runtime,db});assert.equal(changes(),before);
});

test('signed static page gets the first event-loop turn before the chat stack loads',async()=>{
 const {prepareDesktopWorkbench}=await import('../../src/workbench/server.ts');
 const page=await prepareDesktopWorkbench();
 let started=false;
 const controller={list(){throw Error('unexpected')},create(){throw Error('unexpected')},act(){throw Error('unexpected')},inspect(){throw Error('unexpected')}};
 const server=await page.start(controller,{port:0,initializeChat:async()=>{started=true;throw Error('isolated startup test')}});
 try{
   await new Promise<void>(resolve=>setImmediate(resolve));
   assert.equal(started,false);
   const response=await fetch(server.url);
   assert.equal(response.status,200);
   assert.equal(Buffer.from(await response.arrayBuffer()).toString('base64'),page.entry);
   await assert.rejects(server.apiReady!,/isolated startup test/);
   assert.equal(started,true);
 }finally{await server.close()}
});
