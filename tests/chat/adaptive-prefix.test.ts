import test from 'node:test';
import assert from 'node:assert/strict';
import {prefixVector,landmarkModel,measurePrefix} from '../../src/chat/adaptive-prefix.ts';
import type {TurnBlock} from '../../src/chat/types.ts';

const blocks=Array.from({length:4},(_,i)=>({kind:'tool',id:String(i),status:i?'done':'error',
  args:{path:'secret'},result:i===0?'first':'again'} as TurnBlock));
test('pre-request signals are bounded counts with no raw information or future steps',()=>{
  const v=measurePrefix('abc',blocks)!;
  assert.deepEqual(v,prefixVector(4,3,20,5,68,1,1,2));
  assert.doesNotMatch(JSON.stringify(v),/first|secret/);
  assert.equal(measurePrefix('x',blocks.slice(1)),null);
  assert.throws(()=>prefixVector(4,1,1,2,1,0,0,4));
  assert.throws(()=>prefixVector(4,1,1,1,1,5,1,1));
});
const point=(i:number)=>({family:'task'+i,after:4 as const,vector:prefixVector(4,100,10,4,5,i%2,1,1),
  failure:i%2===0,tools:i%2===0?8:0});
test('ridge keeps sample families separate, handles constant features, ignores self, requires support',()=>{
  const rows=Array.from({length:30},(_,i)=>point(i));
  const target={family:'held',after:4 as const,vector:point(0).vector};
  assert.equal(landmarkModel(target,rows.slice(1)),null);
  assert.equal(landmarkModel({...target,family:'task0'},rows),null);
  assert.equal(landmarkModel({...target,after:12},rows),null);
  const est=landmarkModel(target,[...rows,...rows])!;
  assert.equal(est.n,30);
  assert.ok(Math.abs(est.risk-.9)<1e-9);
  assert.ok(Math.abs(est.tools-(9**.9-1))<1e-8);
  assert.deepEqual(landmarkModel(target,[{...target,failure:false,tools:0},...rows]),est);
  assert.throws(()=>landmarkModel(target,[{...point(0),vector:[NaN]}]));
});
