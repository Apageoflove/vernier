/** An expert can borrow only the unreserved fraction of this turn's approved ceiling. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {requestDispatch} from '../../src/chat/request-dispatch.ts';

test('the live scheduling hint subtracts main, held and settled charges and is bound to one turn',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const grant={scope:'abc',id:'one',until:Date.now()+5000,requests:3,microUSD:300,tokens:300,
    main:{requests:1,microUSD:100,tokens:100},models:['local/a'],terms:[{provider:'local',id:'a',served:'a',nanoUSDPerToken:1000}]};
  const broker=requestDispatch(db,grant);
  assert.equal(broker.childBudget('wrong'),null);
  assert.equal(broker.childBudget('abc'),200);
  const row={provider:'local',id:'a',contextWindow:90,maxTokens:10};
  let amount:number|null=null;
  const stream=await broker.call('abc','child',row,()=>{
    amount=broker.childBudget('abc');
    return {result:async()=>({responseModel:'a',stopReason:'stop',usage:{input:50,output:10,cacheRead:0,cacheWrite:0,totalTokens:60}})};
  });
  assert.equal(amount,100);
  await stream.result();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(broker.childBudget('abc'),140);
  assert.ok(broker.childAvailable('abc',row,'a',1000));
});
