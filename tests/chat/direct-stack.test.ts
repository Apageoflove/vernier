import test from 'node:test';
import {createServer} from 'node:http';
import {createHash, randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {setTimeout as wait} from 'node:timers/promises';
import {createChatStack,type DirectHost} from '../../src/chat/index.ts';
import {routeHealth} from '../../src/chat/adaptive-health.ts';
import {directTerm,endpointDigest} from '../../src/chat/direct-route.ts';
import {tmpRoot} from '../helpers/platform.ts';

test('a saved import survives restart, requires exact fresh host approval and runs without a gateway', {timeout:20000},async t=>{
  const root=mkdtempSync(join(tmpRoot,'direct-stack-')),runtime=join(root,'runtime'),project=join(root,'project');
  mkdirSync(project);
  const db=new DatabaseSync(':memory:');
  let calls=0;const denied:string[]=[];
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks).toString());
    if(req.url!=='/v1/chat/completions'||body.model!=='lab/reply:1'){res.writeHead(403).end();return;}
    calls++;
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const event=(item:object)=>'data: '+JSON.stringify({id:'receipt-1',model:body.model,object:'chat.completion.chunk',...item})+'\n\n';
    res.end(event({choices:[{index:0,delta:{role:'assistant',content:'七'},finish_reason:'stop'}]})+
      event({choices:[],usage:{prompt_tokens:100,completion_tokens:10,total_tokens:110}})+'data: [DONE]\n\n');
  });
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
  const address=server.address();assert.ok(address&&typeof address!=='string');
  const origin='http://127.0.0.1:'+address.port;
  const previous=globalThis.fetch;
  globalThis.fetch=async(input,init)=>{
    const url=new URL(input instanceof Request?input.url:input);
    if(url.origin!==origin){denied.push(url.hostname);throw Error('unexpected destination');}
    return previous(input,init);
  };
  let stack:Awaited<ReturnType<typeof createChatStack>>|undefined;
  async function close(){if(stack){await stack.close();stack.store.db.close();stack=undefined;}}
  t.after(async()=>{try{await close();}finally{globalThis.fetch=previous;server.closeAllConnections();server.close();db.close();}});
  const id='custom:desk/lab/reply:1',name='lab/reply:1';
  stack=await createChatStack(runtime,undefined,undefined,{directOnly:true});
  await stack.models.saveProvider({id:'desk',name:'desk',baseUrl:origin+'/v1',api:'openai-completions',
    template:'custom',enabled:true,apiKey:'',headers:{},models:[{id:name,toolCall:true,reasoning:false,contextWindow:64000,maxOutputTokens:12000}]});
  stack.settings.update({thinking:'off',engine:{turnBudgetTokens:1024}});
  const owner=stack.engine.createConversation({project,origin:'user',autoRoute:'balanced',permission:'ask'});
  const stale=stack.models.directKey!(id)!;
  await close();
  const scope=randomUUID(),text='只回七',until=Date.now()+60000;
  const gate=routeHealth(db,{tenant:'isolated',bind:quota=>({pool:'desk',credential:'none',quota,service:'loopback'})});
  let invalid=true;
  const config:DirectHost={directOnly:true,order:[id],configure:keys=>{
    assert.equal(keys.length,1);
    const key=keys[0]!;
    assert.equal(key.endpoint,endpointDigest(origin+'/v1'));
    assert.notEqual(key.generation,stale.generation);
    const term=directTerm({...key,scope,served:name,revision:'test',until,stages:['main'],context:64000,
      output:12000,tools:true,image:false,billing:'local',price:{prompt:0,completion:0,cacheRead:0,cacheWrite:0,reasoning:0}});
    return {mode:'primary',health:{gate},approval:{conversationId:owner.id,project:owner.project,
      digest:createHash('sha256').update(text).digest('hex'),grant:{scope,id:randomUUID(),terms:[invalid?{...term,maxRequests:2}:term],
        models:[term.provider+'/'+term.id],until,requests:1,tokens:76000,microUSD:0,main:{requests:1,tokens:76000,microUSD:0}}}};
  }};
  const before=globalThis.fetch;
  await assert.rejects(createChatStack(runtime,undefined,undefined,config),/模型请求上限无效/);
  assert.equal(globalThis.fetch,before,'failed initialization must undo the process fetch router');
  invalid=false;
  stack=await createChatStack(runtime,undefined,undefined,config);
  await assert.rejects(stack.engine.send(owner.id,{scope:'read',text,requestId:randomUUID()}),/审批/);
  await assert.rejects(stack.engine.send(owner.id,{scope:'read',text:'changed',requestId:scope}),/审批/);
  assert.equal(calls,0);
  const {turnId}=await stack.engine.send(owner.id,{scope:'read',text,requestId:scope});
  for(let i=0;i<500&&stack.engine.isBusy!(owner.id);i++)await wait(10);
  const turn=stack.store.getTurn(turnId)!;
  assert.equal(turn.status,'done',JSON.stringify(turn.blocks).slice(-570));
  assert.equal(turn.modelId,id);
  assert.equal(calls,1);
  assert.deepEqual(denied,[]);
  assert.equal(stack.engine.usageBudget!(scope)?.actual,110);
});
