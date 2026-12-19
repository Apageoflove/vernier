/** Decision matrix for capability, delegation, live price and topology gating. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { jointSchedule } from '../../src/chat/joint-schedule.ts';
import { automaticRouteProfiles } from '../../src/chat/subagents.ts';
import { defaultSettings } from '../../src/chat/store.ts';
import type { ModelInfo } from '../../src/chat/types.ts';

const roles=automaticRouteProfiles(defaultSettings());
const base:ModelInfo={id:'local/free',source:'magpie',providerId:'local',api:'openai-completions',label:'fixture',vision:false,
  toolCall:true,reasoning:true,supportedReasoningLevels:['medium','high'],contextWindow:40000,contextWindowKnown:true,
  maxOutputTokens:12000,pricing:{prompt:0,completion:0}};
const request={roles,models:[base],text:'独立审查多个模块的跨层依赖和接口兼容风险',ranked:[{name:'architect',score:4}],
  budget:0,limit:8192,complex:true,preferred:'high' as const,overrides:{},eligible:()=>true};
test('main handles narrow work and any request that forbids delegation',()=>{
  assert.equal(jointSchedule({...request,complex:false}).pick,null);
  assert.equal(jointSchedule({...request,text:'不要委派，独立审查多个模块'}).pick,null);
  assert.equal(jointSchedule({...request,text:'解释以上问题'}).pick,null);
  assert.equal(jointSchedule({...request,budget:null}).pick,null);
});
test('all 31 roles are visible, explicit roles are never substituted',()=>{
  assert.equal(roles.length,31);
  for(const role of roles){
    const r=jointSchedule({...request,explicit:role.name,models:[{...base,vision:true}]});
    assert.equal(r.pick?.role,role.name);
    assert.equal(r.pick?.fingerprint,role.fingerprint);
  }
  assert.equal(jointSchedule({...request,explicit:'absent'}).pick,null);
});
test('a simultaneous assignment respects model pins and hard capability floors',()=>{
  const data={...request,ranked:[...request.ranked,{name:'debug',score:3}],overrides:{architect:'unavailable'}};
  assert.equal(jointSchedule(data).pick?.role,'debug');
  const incompatible=[{toolCall:false},{contextWindow:100},{contextWindowKnown:false},{pricing:null},
    {supportedReasoningLevels:['medium']},{maxOutputTokens:0},{id:'auto/unlocked'}];
  for(const patch of incompatible) assert.equal(jointSchedule({...request,models:[{...base,...patch}]}).pick,null);
  assert.equal(jointSchedule({...request,eligible:()=>false}).pick,null);
  assert.equal(jointSchedule({...request,text:'独立审查截图和视觉差异'}).pick,null);
});
test('pricing, quota and deterministic order are independent',()=>{
  const paid={...base,id:'local/paid',pricing:{prompt:0.000001,completion:0.000002}};
  assert.equal(jointSchedule({...request,models:[paid]}).pick,null);
  const r=jointSchedule({...request,budget:200000,models:[paid,base]});
  assert.equal(r.pick?.model,'local/free');
  assert.equal(r.pick?.thinking,'high');
  assert.equal(r.pick?.alternate,'local/paid');
  assert.deepEqual(r.pick,jointSchedule({...request,budget:200000,models:[base,paid]}).pick);
  assert.equal(jointSchedule({...request,budget:200000,models:[paid],eligible:()=>false}).pick,null);
});
