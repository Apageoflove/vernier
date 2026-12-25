import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateMicros } from '../../src/chat/supervisor-routing.ts';
import { parseMagpieCatalog } from '../../src/chat/models.ts';

test('catalog preserves cache and reasoning quotes, including zero, without inventing absent rates',()=>{
  const pricing={prompt:'0.000001',completion:0.000002,input_cache_read:'0',input_cache_write:0.000003,internal_reasoning:'0.000004'};
  const model=(p:object)=>parseMagpieCatalog({data:[{id:'test/route',pricing:p}]}).models[0]!.pricing;
  assert.deepEqual(model(pricing),{prompt:1e-6,completion:2e-6,cacheRead:0,cacheWrite:3e-6,reasoning:4e-6});
  assert.deepEqual(model({...pricing,input_cache_read:-1,input_cache_write:'',internal_reasoning:null}),{prompt:1e-6,completion:2e-6});
  assert.equal(model({...pricing,prompt:NaN}),null);
  assert.equal(estimateMicros({pricing:model(pricing)},1000),4000);
});
