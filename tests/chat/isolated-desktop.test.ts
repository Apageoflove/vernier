/** Exercise the real offline desktop stack without registering any remote service. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpRoot } from '../helpers/platform.ts';
import { createChatStack } from '../../src/chat/index.ts';
import { createChatHttp } from '../../src/chat/http.ts';
import type { IncomingMessage,ServerResponse } from 'node:http';

test('disabled stack is lazy, requires the current Coding owner and only proposes before review',async t=>{
  const runtime=mkdtempSync(join(tmpRoot,'isolated-stack-'));
  const old=process.env.HARNESS_TRUTINA_OFFLINE;
  process.env.HARNESS_TRUTINA_OFFLINE='1';
  t.after(()=>{if(old===undefined)delete process.env.HARNESS_TRUTINA_OFFLINE;else process.env.HARNESS_TRUTINA_OFFLINE=old;});
  t.mock.method(globalThis,'fetch',async()=>{throw Error('network disabled');});
  const stack=await createChatStack(runtime);
  const http=createChatHttp(stack);
  t.after(async()=>{http.close();await stack.close();stack.store.db.close();});
  assert.equal(stack.isolated.loaded(),false);
  const owner=stack.engine.createConversation({project:mkdtempSync(join(tmpRoot,'coding-')),title:'local'});
  const call=async(action:string,body:Record<string,unknown>={})=>{
    let reply:unknown;
    const route='/api/chat/isolated/'+action;
    const handled=await http.handle(route,{method:'POST',url:route} as IncomingMessage,{} as ServerResponse,{
      async readJson(){return {conversationId:owner.id,...body};},async send(v){reply=v;},async call(op){return await op();},
      fail(status){throw Error('http '+status);},securityHeaders(){},
    });
    assert.equal(handled,true);
    return reply;
  };
  await assert.rejects(call('state',{conversationId:'other'}),/403/);
  assert.equal(stack.isolated.loaded(),false);
  const config={plugin:'sculta',id:'desk',enabled:true,rate:0,limit:0};
  assert.deepEqual(await call('state'),{profiles:[],jobs:[],artifacts:[],offline:true});
  await call('configure',{config,revision:0});
  await assert.rejects(call('configure',{config,revision:0}),/409/);
  await call('propose',{proposal:{profile:'desk',requestId:'a',input:{code:'base=box(20,20,20)'}}});
  const state=await call('state') as {jobs:{state:string}[]};
  assert.equal(state.jobs[0].state,'awaiting_approval');
  assert.equal(stack.isolated.latest(owner.id)?.phase,'review');
  await assert.rejects(call('library',{id:'../x'}),/404/);
  assert.equal(stack.isolated.loaded(),true);
});
