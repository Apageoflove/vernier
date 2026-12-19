import {test} from 'node:test';
import assert from 'node:assert/strict';
import {prepareDesktopWorkbench} from '../../src/workbench/server.ts';
test('signed page stays available while API is pending, denied writes are never replayed',async()=>{
  const page=await prepareDesktopWorkbench();
  const latch=Promise.withResolvers<never>();
  let calls=0;
  const controller={list(){calls++},create(){calls++},act(){calls++},inspect(){calls++}};
  const server=await page.start(controller,{port:0,initializeChat:()=>latch.promise});
  try{
    const url=new URL(server.url);
    assert.equal(Buffer.from(await (await fetch(url)).arrayBuffer()).toString('base64'),page.entry);
    const w=await fetch(url.origin+'/api/tasks',{method:'POST'});
    assert.equal(w.status,409);
    const response=fetch(url.origin+'/api/chat/bootstrap');
    latch.reject(Error('cold-start failure'));
    await assert.rejects(server.apiReady!,/cold-start failure/);
    assert.equal((await response).status,500);
    assert.equal(calls,0);
  }finally{latch.reject(Error('stop'));await server.close()}
});