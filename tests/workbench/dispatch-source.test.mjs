// Compare actual Svelte subagent cards to the production detail pane in Chromium.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {messagePage} from './next-message-fixture.mjs';

const child = (patch = {}) => ({
  kind: 'subagent', id: 'agent:call-1', agentId: 'agent_1', agentType: 'explore', description: '核对接口', childTurns: [], modelId: 'fast/model', ...patch,
});

test('a dispatched child card states the dispatch choice and the provider report on separate lines',async t=>{
  const page=await messagePage(t);
  await page.evaluate(blocks=>{
    H.state.currentId='conv-1';
    H.state.turns=[];
    for(const block of blocks) document.getElementById('chat').append(
      H.renderBlock(block,{running:block.status==='running',turnId:'turn',conversationId:'conv-1'}));
  },[
    child({status:'completed',summary:'已完成',modelSource:'settings',responseModel:'vendor/actual-1'}),
    child({status:'completed',summary:'已完成',modelSource:'role'}),
    child({status:'running',modelSource:'parent'}),
    child({status:'completed',summary:'已完成',modelId:null,modelSource:'host'})
  ]);
  const cards=page.locator('#chat > .agent-card');
  assert.equal(await cards.count(),4);
  const choice=cards.nth(0).locator('.agent-choice'),provider=cards.nth(0).locator('.agent-reported');
  assert.equal(await choice.count(),1,'the dispatch choice has its own line');
  assert.equal(await provider.count(),1,'the provider report has its own line');
  assert.equal(await choice.textContent(),'派发选择：fast/model（设置覆盖）');
  assert.equal(await choice.getAttribute('data-model-source'),'settings');
  assert.equal(await provider.textContent(),'供应商回报：vendor/actual-1');
  assert.doesNotMatch(await choice.textContent(),/vendor/);
  assert.equal(await cards.nth(1).locator('.agent-choice').textContent(),'派发选择：fast/model（角色定义）');
  assert.equal(await cards.nth(1).locator('.agent-reported').textContent(),'供应商型号未确认');
  assert.equal(await cards.nth(2).locator('.agent-choice').textContent(),'派发选择：fast/model（父会话）');
  assert.equal(await cards.nth(2).locator('.agent-reported').count(),0,'nothing is reported before the child answers');
  assert.equal(await cards.nth(3).locator('.agent-choice').textContent(),'派发选择：未指定（宿主默认）');
});

test('the agent detail panel repeats the choice and the provider report separately',async t=>{
  const page=await messagePage(t,{scripts:['panels.js']});
  await page.evaluate(block=>{
    H.state.currentId='conv-1';
    H.state.turns=[{id:'turn',conversationId:'conv-1',blocks:[block]}];
    H.layout={rightOpen:()=>true,toggleRight(){}};
    H.panels.showAgent('agent:call-1');
  },child({status:'completed',summary:'已完成',modelSource:'settings',responseModel:'vendor/actual-1'}));
  const detail=page.locator('#pane-agents .agent-detail');
  assert.equal(await detail.locator('.agent-choice').textContent(),'派发选择：fast/model（设置覆盖）');
  assert.equal(await detail.locator('.agent-reported').textContent(),'供应商回报：vendor/actual-1');
  assert.match(await detail.locator('.agent-meta').textContent(),/0 个步骤 · fast\/model/);
});
