import test from 'node:test';
import assert from 'node:assert/strict';
import {transfer,handoffContext,type Boundary} from '../../src/chat/adaptive-handoff.ts';
const b={scope:'project',permissions:3,pending:false,cancelled:false,uncertainBill:false,
  state:{epoch:2,seen:['1'],rules:['只读'],nodes:[{text:'校验',state:'open'}],conflicts:[]},
  rows:[{turnId:'x',text:'核实输出',status:'done',evidence:'SECRET'},{turnId:'other',text:'SECRET'}],
  turn:{id:'x',conversationId:'a',userText:'查明原因',blocks:[
    {id:'w',kind:'tool',status:'done',result:'SECRET',args:{path:'SECRET'}},
    {id:'e',kind:'tool',status:'error',result:'SECRET'}]}} as unknown as Boundary;
test('restart material is reproducible and bounded, failures and criteria survive, private tool results do not',()=>{
  const token=transfer(b).binding!;
  const body=handoffContext(token,JSON.parse(JSON.stringify(b)))!;
  for(const part of ['查明原因','只读','核实输出','校验','error','done'])assert.ok(body.includes(part));
  assert.doesNotMatch(body,/SECRET/);
  for(const c of [{scope:'p'},{permissions:4},{pending:true},{cancelled:true},{uncertainBill:true},
    {rows:[]},{state:{...b.state!,epoch:3}},{turn:{...b.turn,outcome:'unconfirmed' as const}},
    {turn:{...b.turn,blocks:[]}}])assert.equal(handoffContext(token,{...b,...c}),null);
});
test('unacknowledged writes, denials, unresolved approval and oversized instructions cannot be replayed',()=>{
  for(const block of [{kind:'tool',status:'running'},{kind:'tool',status:'denied'},
    {kind:'approval',decision:'deny'},{kind:'approval',decision:'pending'},{kind:'subagent',status:'running'}])
    assert.equal(transfer({...b,turn:{...b.turn,blocks:[block as any]}}).hold,'unresolved');
  assert.equal(transfer({...b,turn:{...b.turn,userText:'约束'.repeat(4500)}}).hold,'requires-compaction');
});
