/** Verify the levels outside Pi's session ladder only cross transports with explicit wire support. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { extendedEffort, nativeReasoningPayload } from '../../src/chat/model-reasoning.ts';
import type { ModelInfo } from '../../src/chat/types.ts';

const route:ModelInfo={id:'fixture/extended',label:'test',source:'magpie',providerId:'fixture',
  api:'openai-completions',reasoning:true,toolCall:true,vision:false,contextWindow:8192,maxOutputTokens:500,
  pricing:null,supportedReasoningLevels:['high','max','ultra']};

test('Pi-native levels remain unchanged, while an explicitly advertised extended effort can be serialized',()=>{
  for (const level of ['off','high','max']) assert.equal(extendedEffort(route,level),undefined);
  for (const api of ['openai-completions','openai-responses'] as const) {
    const target={...route,api};
    const value=extendedEffort(target,'ultra');
    assert.equal(value,'ultra');
    assert.deepEqual(nativeReasoningPayload(target,value,{}),api==='openai-responses'
      ?{reasoning:{effort:'ultra'}}:{reasoning_effort:'ultra'});
  }
});

test('a subset, absent capability or withdrawn level cannot manufacture an extended effort',()=>{
  for (const patch of [{reasoning:false},{reasoningSubset:['high']},{supportedReasoningLevels:['high']},
    {supportedReasoningLevels:undefined},{supportedReasoningLevels:[]}]){
    assert.equal(extendedEffort({...route,...patch},'ultra'),undefined);
  }
  assert.throws(()=>extendedEffort({...route,api:'anthropic-messages'},'ultra'),/档位/);
});
