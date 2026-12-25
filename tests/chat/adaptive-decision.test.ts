import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {profiles,identity} from '../../src/chat/adaptive-profile.ts';
import {routeAtBoundary} from '../../src/chat/adaptive-host.ts';
import {observedProgress} from '../../src/chat/adaptive-work.ts';
import {domainOf} from '../../src/chat/auto-route.ts';
import type {ModelCatalog,ModelInfo} from '../../src/chat/types.ts';

const query='估算订单结算和优惠金额是否一致';
function model(id:string,ratio:number,window=64000){
  return {id,source:'magpie',toolCall:true,contextWindowKnown:true,api:'openai-completions',
    reasoning:true,contextWindow:window,maxOutputTokens:4096,pricing:{prompt:ratio*1e-6,completion:ratio*2e-6}} as ModelInfo;
}
function decide(pool:ModelInfo[],text=query,history?:ReturnType<typeof profiles>){
  const catalog={list:()=>pool,relayTarget:(id:string)=>({id,trusted:true,served:id})} as unknown as ModelCatalog;
  return routeAtBoundary({host:{mode:'shadow',history},catalog,scope:'job',text,preferred:'off',
    progress:observedProgress([],4100),boundary:'start',limit:2048,handoffTokens:512,baseline:'none'})!;
}
test('cold decisions survive price noise and catalog permutation across unseen task shapes',()=>{
  for(const text of [query,'规划用户档案迁移','debug a concurrent queue','解释一句话','跨模块设计和验证缓存']){
    const choices=new Set<string>();
    for(const ratio of [.99,1,1.01]){
      const pool=[model('opaque-east',ratio,68000),model('opaque-west',1)];
      for(const order of [pool,[...pool].reverse()]){
        const r=decide(order,text);
        assert.equal(r.candidates.length,2);
        choices.add(r.selected!.model);
      }
    }
    assert.equal(choices.size,1);
  }
  assert.equal(decide([model('x',1),model('y',.3)]).selected!.model,'y');
});
test('the observer distinguishes a forced choice from a comparison and never invents a quote',()=>{
  const priced=model('paid',1),unknown=model('unknown',1);
  unknown.pricing=null;
  const r=decide([unknown,priced]);
  assert.equal(r.selected!.model,'paid');assert.equal(r.coverage.unpriced,1);
  assert.equal(r.coverage.comparable,1);assert.equal(r.coverage.basis,'single');
  assert.equal(decide([unknown]).action,'wait');
  assert.equal(decide([model('x',1),model('y',1)]).coverage.basis,'cold');
});
test('opposing specializations transfer to unseen tasks, independently of price, order or model name',()=>{
  const texts=['核对订单结算和优惠比例','计算订单优惠金额','统计订单结算异常','核对货物重量和体积','检查货物重量','计算货物重量差异'];
  const asks=[query,'货物重量和体积核算'];
  for(const names of [['a','z'],['z','a']]){
    const db=new DatabaseSync(':memory:'),history=profiles(db,'scope');
    const models=names.map((id,i)=>model(id,i?1:2));
    for(const [i,text] of texts.entries())for(const [j,m] of models.entries()){
      const domain=domainOf(text);assert.equal(domain,domainOf(query));
      history.record({text,domain,role:'primary',task:i+':'+m.id,service:identity(m,m.id),
        verdict:j===Number(i>=3)?'pass':'fail',reworked:false,severe:false});
    }
    for(const [i,q] of asks.entries()){
      const r=decide(models,q,history);
      assert.equal(r.selected!.model,names[i]);assert.equal(r.coverage.basis,'evidence');
      assert.ok(r.selected!.evidence.information>0);
      assert.doesNotMatch(JSON.stringify(r),/订单|货物|重量|terms|family/);
    }
    db.close();
  }
});
