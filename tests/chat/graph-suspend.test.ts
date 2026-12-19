import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {taskGraphs,graphDraft,graphObservation,type Graph} from '../../src/chat/supervisor-graph.ts';
test('shutdown saves suspended dependants and only explicit resumption starts another attempt',async()=>{
 const kv=new Map<string,unknown>();const ids:string[]=[];let allow=true;
 const host:Parameters<typeof taskGraphs>[0]={
  store:{getState:<T>(k:string)=>structuredClone(kv.get(k)) as T,setState:(k,x)=>{kv.set(k,structuredClone(x))}},
  notify(){},check(){if(!allow)throw Error('expired')},
  async execute(g,n,signal,bind){
   ids.push(n.requestId);bind('job-'+ids.length);
   if(ids.length===1)await new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}));
   return {phase:signal.aborted?'failed':'succeeded',result:'receipt'};
  },
 };
 const nodes=['a','b'].map((requestId,i)=>({requestId,after:i?['a']:[],task:requestId,role:'explorer',acceptance:'verified',tokenLimit:500}));
 const project=process.cwd();
 const g:Graph={id:'g',project,conversationId:'c',policy:1,grant:0,history:[],intent:1,revision:0,...graphDraft(project,{nodes,goal:'pause'})};
 const r=taskGraphs(host);r.start(g);await delay(2);await r.close();
 const next=taskGraphs(host),state=next.read('c')!;
 assert.deepEqual(state.nodes.map(n=>n.phase),['paused','paused']);assert.deepEqual(ids,['a']);
 const input={graphId:'g',id:'a',action:'resume',revision:state.revision};
 allow=false;assert.throws(()=>next.change('c',input),/expired/);
 allow=true;next.change('c',input);await delay(2);
 assert.deepEqual(ids,['a','a','b']);assert.ok(next.read('c')!.nodes.every(n=>n.phase==='succeeded'));
 await next.close();
});
test('foreground exception accepts only complete read commands; shell policy remains separate',()=>{
 for(const x of ['pwd','ls -la','cat ./file','head docs/a.md'])assert.ok(graphObservation('bash',x),x);
 for(const x of ['Get-Content -LiteralPath src/x.ts','Get-Location',"Get-Item 'a b.txt'"])assert.ok(graphObservation('powershell',x));
 for(const x of ['cat ../b','cat a > b','ls; echo a','cat $(date)','cat /tmp/x','Get-Content a | Set-Content b','Get-Item -x','Get-Item a\nls','ls -la && pwd','Get-Location\x60'])for(const t of ['bash','powershell'])assert.ok(!graphObservation(t,x),x);
});
