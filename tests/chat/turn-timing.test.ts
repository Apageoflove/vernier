import {test} from 'node:test';
import assert from 'node:assert/strict';
import {turnTiming} from '../../src/chat/turn-timing.ts';
import type {TurnBlock} from '../../src/chat/types.ts';
const at=(n:number)=>new Date(n).toISOString();
const approval=(a:number,b:number):TurnBlock=>({kind:'approval',id:'a',approvalId:'a',toolName:'bash',summary:'',decision:'allow',requestedAt:at(a),decidedAt:at(b)});
const tool=(a:number,b:number,c:number,d:number):TurnBlock=>({kind:'tool',name:'bash',id:'t',args:{},result:'',status:'done',startedAt:at(a),dispatchedAt:at(b),readyAt:at(c),endedAt:at(d)});
const base={startedAt:at(0),endedAt:at(173221),status:'done' as const};
test('union of approval windows leaves 7905 ms unassigned without model evidence',()=>{
  const timing=turnTiming({...base,blocks:[approval(0,100000),approval(100,165316)]},[]);
  assert.deepEqual(timing,{total:173221,approval:165316,unknown:7905,model:0,queue:0,launch:0,tool:0,partial:false});
});
test('clip parallel calls, never charge waiting to model, distinguish queue and launch',()=>{
  const turn={...base,endedAt:at(1000),blocks:[tool(10,300,400,810),tool(15,350,450,900),approval(20,120),approval(80,220)]};
  assert.deepEqual(turnTiming(turn,[{at:at(100),llmMs:130},{at:at(1090),llmMs:140}]),
    {total:1000,queue:90,launch:100,approval:200,tool:500,model:60,unknown:50,partial:false});
});
test('legacy missing timestamps remain unknown and invalid bounds have no total',()=>{
  const turn={...base,blocks:[{...tool(0,2,3,4),dispatchedAt:undefined,readyAt:undefined}]};
  assert.equal(turnTiming(turn,[])?.unknown,173221);
  assert.equal(turnTiming(turn,[])?.partial,true);
  assert.equal(turnTiming({...turn,endedAt:null},[]),undefined);
});

test('time between attempts is excluded even across a date boundary and host checks are counted once',()=>{
  const day=86400000;
  const timing=turnTiming({...base,endedAt:at(day+1000),blocks:[approval(0,100)],
    intervals:[{phase:'paused',start:at(150),end:at(day+150)},
      {phase:'check',start:at(day+800),end:at(day+950)}]},[]);
  assert.equal(timing?.total,1000);
  assert.equal(timing?.paused,day);
  assert.equal(timing?.check,150);
  assert.equal(timing?.unknown,750);
});
