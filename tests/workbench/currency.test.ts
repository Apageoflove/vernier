import test from 'node:test';
import assert from 'node:assert/strict';
import {formatCharges,setMoney} from '../../presentation/currency.ts';
test('CNY by default, preserve original units, missing, zero, precision and aggregation',()=>{
 const rows=[{currency:'USD',amount:.129914},{currency:'CNY',amount:1}];
 assert.equal(formatCharges(rows),'≈￥1.9094');
 assert.equal(formatCharges(rows,{unit:'USD',rate:8}),'≈$0.2549');
 assert.equal(rows[0]!.amount,.129914);
 assert.equal(formatCharges([{currency:'CNY',amount:0},{currency:'EUR',amount:.000001}]),'￥0.00 + EUR 0.000001');
 assert.equal(formatCharges([]),'');
 assert.throws(()=>setMoney({unit:'USD',rate:0}));
});

import {quote,writePrices} from '../../presentation/billing-rules.ts';
test('local price rules fill only missing costs, keep zero bills, reject incomplete counts and never double-count reasoning',()=>{
 const rule={model:'x',input:2,output:4,cacheRead:.5,cacheWrite:1,unit:'CNY' as const};
 const row={model:'x',tokens:1000,input:500,output:100,cacheRead:300,cacheWrite:100,reasoningTokens:90,cost:null};
 assert.deepEqual(quote(row,rule),{currency:'CNY',amount:.00165,estimated:true});
 for(const mod of [{cost:0},{cost:.5},{model:'z'},{input:null},{cacheRead:null},{tokens:900},{output:-1}]){
   assert.equal(quote({...row,...mod},rule),null);
 }
 assert.equal(quote({...row,tokens:700,cacheRead:null},rule)?.amount,.0015);
 assert.equal(quote({...row,cacheWrite:null},rule),null);
 assert.throws(()=>writePrices([rule,rule]),/单价/);
 assert.throws(()=>writePrices([{...rule,input:Infinity}]),/单价/);
});
