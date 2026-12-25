import test from 'node:test';
import assert from 'node:assert/strict';
import { forecast, highestRate, settlement } from '../../src/chat/adaptive-cost.ts';
import type {StepUsage} from '../../src/chat/types.ts';

const tariff={prompt:1,completion:2,cacheRead:.5,cacheWrite:3,reasoning:4};
const load={input:100,read:30,write:10,output:40,reasoning:20,calls:2,retry:.25,rework:.5};
test('remaining cost includes all stages, cache and nested retry without double billing reasoning',()=>{
  const f=forecast((['main','expert','handoff','verify'] as const).map(stage=>({stage,load,tariff})))!;
  assert.equal(f.stageUSD.main,(60+15+30+40+80)*2);
  assert.equal(f.expectedMicroUSD,450*4*1.25*1.5*1e6);
  assert.equal(Object.values(f.componentUSD).reduce((a,b)=>a+b),f.expectedMicroUSD/1e6);
  assert.equal(f.stageUSD.retry,450); assert.equal(f.stageUSD.rework,1125);
  assert.equal(highestRate(tariff),4);
  assert.deepEqual(f.assumed,[]);
});
test('unknown price, overflows and invalid or overlapping counts never imply free calls',()=>{
  for(const change of [{input:39},{reasoning:41},{calls:0},{read:-1},{retry:1.1},{rework:NaN},{calls:1e13}])
    assert.equal(forecast([{stage:'main',tariff,load:{...load,...change}}]),null);
  for(const p of [null,{...tariff,cacheRead:Infinity},{...tariff,prompt:-1}])
    assert.equal(forecast([{stage:'verify',tariff:p,load}]),null);
  const f=forecast([{stage:'main',tariff:{prompt:0,completion:0},load}])!;
  assert.equal(f.expectedMicroUSD,0);assert.equal(f.assumed.length,3);
});
test('gateway bills are distinct from estimated spend and incomplete receipts',()=>{
  const row={id:'a',cost:.12,costSource:'gateway',currency:'USD'} as StepUsage;
  assert.equal(settlement([row],1),.12);assert.equal(settlement([row,row],2),null);
  assert.equal(settlement([row],2),null);assert.equal(settlement([],0),null);
  for(const bad of [{currency:'EUR'},{costSource:'catalog' as const},{cost:null},{cost:NaN}])
    assert.equal(settlement([{...row,...bad}],1),null);
});
