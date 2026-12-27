// Verify the presentation boundary for settings without calling a server or touching credentials.
import test from 'node:test';
import assert from 'node:assert/strict';
import { editorQueue, generalDiff, codingConversation, policyBody, writerPaths } from '../../presentation/settings-state.ts';
import { collectModels,templatesFor,providerDraft,providerPayload,mergeRows } from '../../presentation/settings-provider.ts';

test('only checked user choices survive refresh, discovery and copies cannot grant automatic billing',()=>{
  const form=providerDraft();
  form.models=mergeRows([],[{id:'lab/a',selected:true,autoBilling:'metered'}]);
  assert.equal(providerPayload(form).models[0].autoBilling,undefined);
  form.models[0].autoBilling='plan';
  form.models=mergeRows(form.models,[{id:'lab/a',autoBilling:'free'}]);
  assert.equal(providerPayload(form).models[0].autoBilling,'plan');
  assert.equal(providerDraft({...providerPayload(form),id:'one'},true).models[0].autoBilling,undefined);
  form.models[0].selected=false;
  assert.deepEqual(providerPayload(form).models,[]);
  assert.equal(collectModels(form.models,false)[0].autoBilling,undefined);
});
test('provider drafts retain manual metadata and explicit deselection, without copying private fields',()=>{
  const source={id:'acme',name:'厂商',api:'openai-completions',template:'custom',enabled:true,baseUrl:'https://host.invalid',
    headers:{'X-Demo':'unit'},models:[{id:'row',reasoning:true,reasoningSubset:['low'],reasoningOffMode:'omit',contextWindow:9000,sources:{contextWindow:'user' as const}}]};
  const form=providerDraft(source);
  const copy=providerDraft(source,true);
  assert.equal(copy.id,'');assert.equal(copy.baseUrl,'');assert.equal(copy.enabled,false);assert.deepEqual(copy.headers,[]);
  assert.equal(copy.models[0].id,'row');
  const [row]=form.models;row.selected=false;
  assert.deepEqual(collectModels(form.models),[]);
  const merged=mergeRows(form.models,[{id:'row',selected:true,contextWindow:1024}]);
  assert.equal(merged[0].selected,false);assert.equal(merged[0].contextWindow,9000);
  row.selected=true;
  assert.equal(providerPayload(form).models[0].reasoningOffMode,'omit');
  assert.deepEqual(providerPayload(form).models[0].reasoningSubset,['low']);
  assert.equal(providerPayload(form).models[0].sources?.contextWindow,'user');
  assert.equal(templatesFor({example:{label:'示例'}})[0].name,'示例');
});

test('queued edits retain the displayed base by group, even when the host changes other fields',async()=>{
  const edits:unknown[]=[];
  const submit=editorQueue({engine:{turnBudgetTokens:5,fallbackAfter:3},theme:'dark'},async(patch,base)=>{
    edits.push(base);
    if(patch.theme) throw Object.assign(Error('conflict'),{status:409});
    return {engine:{turnBudgetTokens:8,fallbackAfter:3},theme:'light'};
  });
  await Promise.all([submit({engine:{turnBudgetTokens:8}}),submit({engine:{turnBudgetTokens:10}})]);
  await assert.rejects(submit({theme:'system'}),/conflict/);
  await assert.rejects(submit({theme:'dark'}),/conflict/);
  assert.deepEqual(edits,[{engine:{turnBudgetTokens:5,fallbackAfter:3}},{engine:{turnBudgetTokens:8,fallbackAfter:3}},{theme:'dark'},{theme:'dark'}]);
});
test('restoring selected preferences never carries another setting from a preset',()=>{
  const current={engine:{turnBudgetTokens:5},theme:'dark'};
  const next={theme:'system',permission:'all',engine:{turnBudgetTokens:0,other:'ignored'},compaction:{enabled:false,thresholdPercent:55}};
  assert.deepEqual(generalDiff(current,next,'engine').patch,{engine:{turnBudgetTokens:0}});
  assert.deepEqual(generalDiff(current,next,'compaction.enabled').patch,{compaction:{enabled:false}});
  assert.deepEqual(generalDiff(current,next).patch,{theme:'system',engine:{turnBudgetTokens:0},compaction:{enabled:false,thresholdPercent:55}});
});
test('supervisor validates tiers, families, limits, and never treats a bot conversation as a writer',()=>{
  const policy={mode:'auto',tierModels:{T1:'inherit',T2:'local/writer'},modelAllowlist:[],maxParallel:4,sessionTokenLimit:2500,childDurationMs:45000,costCeilingUSD:null};
  const body=policyBody(policy,'local/writer\nlocal/writer','local/writer custom');
  assert.deepEqual(body.policy.modelAllowlist,['local/writer']);
  assert.deepEqual(body.policy.modelFamilies,{'local/writer':'custom'});
  assert.throws(()=>policyBody(policy,'local/reader',''),/档位/);
  assert.throws(()=>policyBody(policy,'local/writer','local/writer x\nlocal/writer y'),/模型族/);
  assert.throws(()=>policyBody(policy,'inherit',''),/模型 ID/);
  assert.throws(()=>writerPaths('a\n'.repeat(33)),/32/);
  assert.deepEqual(writerPaths('src/a.ts\n\n src/b.ts'),['src/a.ts',' src/b.ts']);
  const state={currentId:'a',convs:new Map([['a',{id:'a',project:'x',origin:'bot'}]])};
  assert.equal(codingConversation(state),null);
  state.convs.get('a')!.origin='user';
  assert.equal(codingConversation(state)?.project,'x');
});
