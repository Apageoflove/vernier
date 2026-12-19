import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {graphDraft,taskGraphs,type Graph} from '../../src/chat/supervisor-graph.ts';
const project=process.cwd();
const job=(requestId:string,after:string[]=[])=>({requestId,task:requestId,acceptance:'verify',tokenLimit:500,role:'explorer',after});
const nodes=[job('slow'),job('fast'),job('check',['fast']),job('end',['check'])];
function setup(){
 const state=new Map<string,unknown>(),started:string[]=[],completed:string[]=[];
 const host:Parameters<typeof taskGraphs>[0]={
  store:{getState:<T>(key:string)=>structuredClone(state.get(key)) as T,setState:(key,x)=>{state.set(key,structuredClone(x));}},
  check(){},notify(){},
  async execute(g,n,signal,bind){
   started.push(n.task);bind(n.requestId+n.attempt);
   if(n.task==='slow')await new Promise<void>(yes=>signal.addEventListener('abort',()=>yes(),{once:true}));
   completed.push(n.task);
   return {phase:n.task==='fast'&&n.attempt===1||signal.aborted?'failed':'succeeded',result:'receipt'};
  },
 };
 const runner=taskGraphs(host);
 const init:Graph={id:'graph',project,conversationId:'c',policy:1,grant:0,history:[],intent:1,revision:0,...graphDraft(project,{nodes,goal:'unit'})};
 const current=()=>runner.read('c')!;
 const act=(id:string,action:string,extra:object={})=>runner.change('c',{id,action,graphId:'graph',revision:current().revision,...extra});
 return {runner,host,current,act,started,completed,init};
}
test('failed branches do not block independent work, stale UI cannot spend, local retry avoids wave barrier',async()=>{
 const {runner,started,completed,init,current,act}=setup();
 const ack=runner.start(init);
 assert.deepEqual(started,[]);await delay(5);
 assert.deepEqual(current().nodes.map(n=>n.phase),['running','failed','blocked','blocked']);
 assert.throws(()=>runner.change('c',{graphId:'graph',action:'retry',id:'fast',revision:ack.revision}));
 act('fast','retry');await delay(5);
 assert.deepEqual(completed,['fast','fast','check','end']);assert.equal(started.filter(n=>n==='slow').length,1);
 act('slow','pause');await delay(5);assert.equal(current().nodes[0]!.phase,'paused');
 act('slow','resume');await delay(5);assert.equal(current().nodes[0]!.phase,'running');
 await runner.close();
});
test('intent revision archives only the dependent subtree and restores it under fresh dispatch IDs',async()=>{
 const {runner,started,init,current,act}=setup();runner.start(init);await delay(2);
 act('fast','revise',{task:'different'});await delay(3);
 assert.deepEqual(current().history[0]!.nodes.map(n=>n.requestId),['fast','check','end']);
 act('fast','restore',{version:0});await delay(3);
 assert.equal(current().intent,3);assert.equal(current().nodes[1]!.task,'fast');
 act('end','extend',{task:'inspect files'});await delay(5);
 assert.equal(current().nodes.at(-1)?.phase,'succeeded');
 assert.deepEqual(current().nodes.at(-1)?.parents,['end']);
 assert.equal(current().nodes[2]!.attempt,3);assert.equal(started.filter(n=>n==='slow').length,1);
 await runner.close();
});
test('reload does not auto-dispatch, ambiguous work cannot be retried, cyclic and unverified writes are rejected',async()=>{
 const {runner,host,init}=setup();runner.start(init);await delay(4);
 const cold=taskGraphs(host);const g=cold.read('c')!;
 assert.equal(g.nodes[0]!.phase,'interrupted');
 assert.throws(()=>cold.change('c',{graphId:'graph',id:'slow',revision:g.revision,action:'retry'}));
 assert.throws(()=>graphDraft(project,{goal:'x',nodes:[job('a',['b']),job('b',['a'])]}));
 assert.throws(()=>graphDraft(project,{goal:'x',nodes:[job('a'),{...job('b'),role:'writer',allowedPaths:['src']}]}));
 await runner.close();
});
