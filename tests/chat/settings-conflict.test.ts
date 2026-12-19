/** The browser submits the saved view it actually edited. Non-overlapping changes need no forced refresh. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createChatHttp } from '../../src/chat/http.ts';
import type { ChatHttpContext } from '../../src/chat/http.ts';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpRoot } from '../helpers/platform.ts';
import { createChatStack } from '../../src/chat/index.ts';
import type { IncomingMessage,ServerResponse } from 'node:http';

test('stale field is refused at the desktop settings writer without dropping independent edits',async t=>{
  const runtime=mkdtempSync(join(tmpRoot,'settings-cas-'));
  t.mock.method(globalThis,'fetch',async()=>{throw Error('offline');});
  const stack=await createChatStack(runtime);
  const http=createChatHttp(stack as ChatHttpContext);
  t.after(async()=>{http.close();await stack.close();stack.store.db.close();});
  const resource=async(action:string,body:Record<string,unknown>)=>{
    let item:unknown;
    const result=await http.handle('/api/chat/settings-resources/'+action,{method:'POST'} as IncomingMessage,{} as ServerResponse,{
      async readJson(){return body;},async send(value){item=value;},async call(op){return await op();},securityHeaders(){},fail(status){throw Error('status '+status);},
    });
    assert.ok(result);
    return item as {item:{id:string;revision:number}};
  };
  const {item}=await resource('create',{kind:'general',name:'local'});
  await resource('archive',{kind:'general',id:item.id,expectedRevision:item.revision});
  await assert.rejects(resource('archive',{kind:'general',id:item.id,expectedRevision:item.revision}),/409/);
  const old=stack.settings.get();
  const submit=(body:Record<string,unknown>)=>http.handle('/api/chat/settings',{method:'POST'} as IncomingMessage,{} as ServerResponse,{
    async readJson(){return body;},async send(){},async call(op){return await op();},securityHeaders(){},fail(status){throw Error('status '+status);},
  });
  const next=old.theme==='dark'?'light':'dark';
  await submit({theme:next,__base:{theme:old.theme}});
  assert.equal(stack.settings.get().theme,next);
  await assert.rejects(submit({theme:old.theme,__base:{theme:old.theme}}),/409/);
  assert.equal(stack.settings.get().theme,next);
  await submit({theme:old.theme,__base:{theme:next}});
  assert.equal(stack.settings.get().theme,old.theme);
});
