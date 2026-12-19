import {test} from 'node:test';
import assert from 'node:assert/strict';
import {assistantExtension} from '../../src/chat/assistant.ts';
import {watchAddress,publicAddress} from '../../src/chat/web-watch.ts';

test('first tool call supports the observed matching daily discriminator and nested schedule',async()=>{
 const ext=assistantExtension({scheduler:()=>null,settings:()=>({})} as never);
 const tool=ext.tools!({conversation:{origin:'assistant:app'}} as never).find(t=>t.name==='propose_watch')!;
 const run=async (type:string)=>await (tool.execute as Function)('first',{name:'每日更新',prompt:'简报',timeZone:'Asia/Shanghai',schedule:{daily:{time:'09:00'},type},sources:['https://nodejs.org/en/feed/blog.xml']});
 const valid=await run('daily');assert.match(valid.content[0].text,/每天 09:00/);assert.match(valid.content[0].text,/等待用户/);
 await assert.rejects(run('weekly'));
});
test('synthetic addresses fail closed outside the exact public HTTPS opt-in',async()=>{
 const url=new URL('https://nodejs.org/en/feed/blog.xml?private=1'),signal=new AbortController().signal;
 let requests=0;
 const resolver=async(input:unknown)=>{
   requests++;assert.equal(input,'https://dns.alidns.com/resolve?name=nodejs.org&type=A');
   return Response.json({Status:0,Answer:[{type:1,data:'192.168.0.1'}]});
 };
 for(const host of ['','other.example','example.nodejs.org'])assert.equal(await watchAddress(url,'198.18.0.1',signal,host,resolver),'198.18.0.1');
 assert.equal(await watchAddress(new URL('http://nodejs.org/'),'198.18.0.2',signal,'nodejs.org',resolver),'198.18.0.2');
 assert.equal(requests,0);assert.equal(publicAddress(await watchAddress(url,'198.18.0.1',signal,'nodejs.org',resolver)),false);
 assert.equal(requests,1);
 for(const ip of ['127.0.0.1','0.0.0.0','169.254.169.254','198.19.0.1','10.0.0.2','203.0.113.1','::1'])assert.equal(publicAddress(ip),false);
 assert.equal(publicAddress('104.16.212.131'),true);
});
