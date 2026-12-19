// Regression for unrelated injection records arriving with a valid memory envelope.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {receipt,type MemoryHost} from '../../presentation/session-receipts.ts';
test('deny foreign switches and mismatched turn history, including secondary responses',async()=>{
  const api={
    conversationMemory:async()=>({conversationId:'x',enabled:true,lastInjection:{entries:[{switchKey:'key'}],scopes:[]}}),
    conversationInjections:async()=>({conversationId:'y',turn:{id:'z'},controls:[]})
  };
  const H={api} as unknown as MemoryHost;
  await assert.rejects(receipt(H,'x',false),/开关/);
  await assert.rejects(receipt(H,'y',true,'m'),/轮次/);
  await assert.rejects(receipt(H,'y',false),/无效/);
});
