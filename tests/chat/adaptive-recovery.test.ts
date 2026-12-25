import test from 'node:test';
import assert from 'node:assert/strict';
import {noteRejection,recoverChecks} from '../../src/chat/adaptive-recovery.ts';
import type {Diagnosis} from '../../src/chat/independent-check.ts';

const ctx={turn:'turn',conversation:'a',scope:'project',permissions:3,epoch:2,service:'v1',thinking:'low',
  runner:'verify',revision:4,plan:'suite',snapshot:'code',criteria:[
    {id:'A',revision:3,text:'secret one'},{id:'B',revision:2,text:'secret two'}]};
const diagnosis:Diagnosis={severe:false,total:2,failed:[{position:1,category:'implementation'}]};
test('durable diagnosis references failed acceptance rows, resists replay and leaves no input text',()=>{
  const record=noteRejection(ctx,diagnosis,'secret answer');
  assert.doesNotMatch(JSON.stringify(record),/secret|suite|code|project|verify/);
  const stored=JSON.parse(JSON.stringify(record));
  const hint=recoverChecks(stored,ctx);
  assert.deepEqual(hint,{action:'repair',passed:1,failed:[{position:1,category:'implementation'}]});
  for(const delta of [{turn:'other'},{conversation:'b'},{scope:'other'},{permissions:4},{epoch:3},{service:'v2'},
    {thinking:'high'},{runner:'v2'},{revision:5},{plan:'new'},{snapshot:'changed'},{criteria:[...ctx.criteria].reverse()},
    {criteria:ctx.criteria.map(r=>({...r,text:'new'}))}]){
    assert.throws(()=>recoverChecks(stored,{...ctx,...delta}));
  }
  for(const delta of [{total:100},{failed:[]},{failed:[{position:-1,category:'implementation'}]},{proof:'x'},{state:'approved'}])
    assert.throws(()=>recoverChecks({...record,...delta} as typeof record,ctx));
});

test('stop after a repeated unchanged failed attempt and forbid automatic replay of severe defects',()=>{
  const note=noteRejection(ctx,diagnosis,'same');
  assert.throws(()=>recoverChecks(noteRejection(ctx,diagnosis,'same',note),ctx),/重复/);
  const moved={...ctx,snapshot:'new code'};
  assert.equal(recoverChecks(noteRejection(moved,diagnosis,'same',note),moved).action,'repair');
  assert.equal(recoverChecks(noteRejection(ctx,diagnosis,'changed',note),ctx).action,'repair');
  for(const d of [{...diagnosis,severe:true},{...diagnosis,failed:[{position:0,category:'safety' as const}]}]){
    assert.throws(()=>recoverChecks(noteRejection(ctx,d,'same'),ctx),/严重/);
  }
  for(const [category,action] of [['requirements','clarify'],['verification','verify'],['unclassified','inspect']] as const){
    const n=noteRejection(ctx,{...diagnosis,failed:[{position:0,category}]},'x');
    assert.equal(recoverChecks(n,ctx).action,action);
  }
  assert.throws(()=>noteRejection(ctx,{...diagnosis,failed:[...diagnosis.failed,...diagnosis.failed]},'x'));
  assert.throws(()=>noteRejection(ctx,{...diagnosis,total:1},'x'));
  assert.throws(()=>noteRejection({...ctx,snapshot:''},diagnosis,'x'));
});
