import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { independentCheck } from '../../src/chat/independent-check.ts';
import { identity, profiles, summarize, type Sample } from '../../src/chat/adaptive-profile.ts';
import type { ModelInfo } from '../../src/chat/types.ts';
test('environment failures, missing assertions and skipped checks cannot downgrade a model',async()=>{
  for(const [skipped,id,expected] of [[1,'ok',false],[0,'wrong',false],[0,'ok',true]] as const){
    const check=independentCheck({scope:'case',runner:'test',revision:1,required:['ok'],snapshot:()=> 'frozen',
      run:async()=>({exit:1,skipped,checks:[{id,ok:false}]})});
    assert.equal(!!(await check.evaluate('answer')).rejected,expected);
  }
});
test('learn from other families without prompt storage or per-retry weighting',()=>{
  const db=new DatabaseSync(':memory:');
  const host=profiles(db,'private-owner'),other=profiles(db,'elsewhere');
  const same='请核对结算订单编号 2345';
  for(let i=0;i<20;i++)assert.ok(host.record({...s,task:'r'+i,text:'请核对结算订单编号 '+i}));
  assert.equal(host.get('s','dev','primary',same).transfer?.distinct,0);
  assert.equal(host.get('s','dev','primary',same).retry,other.get('s','dev','primary',same).retry);
  const alt='统计本月订单结算差异';
  assert.equal(host.get('s','dev','primary',alt).transfer?.distinct,1);
  for(const p of [other.get('s','dev','primary',alt),host.get('s','dev','review',alt),
    host.get('s','other','primary',alt),host.get('other','dev','primary',alt)])assert.equal(p.transfer?.information,0);
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM route_features_v1').all()),/订单|请核对|private-owner/);
  assert.ok(host.record({...s,task:'bad',text:alt,verdict:'fail'}));
  assert.ok(!host.record({...s,task:'bad',text:'另一份任务',reworked:true}));
  assert.ok(host.record({...s,task:'bad',text:alt,reworked:true}));
  assert.ok(host.get('s','dev','primary',same).transfer!.rework>.2);
  assert.ok(host.record({...s,task:'network',text:'网络故障',verdict:'outage'}));
  assert.equal(host.get('s','dev','primary',alt).transfer?.distinct,1);
  db.close();
});
const s:Sample={task:'job',service:'s',domain:'dev',role:'primary',verdict:'pass',reworked:false,severe:false};

test('learn once from independent receipt, isolate projects, roles, versions and roll off old evidence',()=>{
  const db=new DatabaseSync(':memory:');let t=1;
  const a=profiles(db,'owner/project',()=>t), b=profiles(db,'other',()=>t);
  assert.ok(a.record(s));assert.ok(!a.record({...s,verdict:'fail'}));
  assert.equal(a.get('s','dev','primary').n,1);
  for(const p of [a.get('s','dev','verify'),a.get('s','docs','primary'),b.get('s','dev','primary'),a.get('v2','dev','primary')])
    assert.deepEqual(p,summarize([]));
  assert.throws(()=>a.record({...s,verdict:'done' as any}));assert.throws(()=>a.record({...s,severe:true}));
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM route_observations_v1').all()),/owner|project|job|primary/);
  const m={id:'one',api:'a'} as unknown as ModelInfo;
  assert.notEqual(identity(m,'v1'),identity(m,'v2'));assert.notEqual(identity(m,'v1'),identity({...m,vision:true},'v1'));
  t+=31*86400000;assert.equal(a.get('s','dev','primary').n,0);db.close();
});
test('a verified correction over the same service and role replaces a failure once, retaining rework',()=>{
  const d=new DatabaseSync(':memory:');const a=profiles(d,'p');
  assert.ok(a.record({...s,verdict:'fail'}));
  assert.ok(!a.record({...s,reworked:true,service:'other'}));
  assert.ok(a.record({...s,reworked:true}));assert.ok(!a.record({...s,reworked:true}));
  assert.equal(a.get('s','dev','primary').n,1);assert.equal(a.get('s','dev','primary').rework,2/6);
  assert.ok(a.get('s','dev','primary').success>.5);d.close();
});
test('a later severe independent defect takes precedence over a nonsevere result without extra votes',()=>{
  const db=new DatabaseSync(':memory:'),host=profiles(db,'private');
  for(const verdict of ['fail','pass']as const){
    const earlier={...s,verdict,task:verdict,text:'same family'};
    const urgent={...earlier,verdict:'fail' as const,severe:true};
    assert.ok(host.record(earlier));
    assert.ok(!host.record({...urgent,service:'other'}));
    assert.ok(!host.record({...urgent,text:'another family'}));
    assert.ok(host.record(urgent));
    assert.ok(!host.record(urgent));
    assert.ok(!host.record({...earlier,verdict:'pass',reworked:true}));
  }
  const p=host.get('s','dev','primary');
  assert.equal(p.n,2);assert.equal(p.severe,2);assert.ok(p.success<.5);db.close();
});
test('a failed feature write cannot leave a partial sample or break a host transaction',()=>{
  const db=new DatabaseSync(':memory:'),h=profiles(db,'private');
  db.exec("BEGIN; CREATE TRIGGER fail_feature BEFORE INSERT ON route_features_v1 BEGIN SELECT RAISE(ABORT,'invalid'); END;");
  assert.throws(()=>h.record({...s,text:'private'}),/invalid/);
  assert.equal(h.get('s','dev','primary').n,0);
  assert.ok(db.isTransaction);db.exec('ROLLBACK');db.close();
});
test('recent regression and availability are distinct, bounded signals',()=>{
  const db=new DatabaseSync(':memory:');const a=profiles(db,'p');
  for(let i=0;i<44;i++)a.record({...s,task:String(i),verdict:i>=40?'fail':'pass',reworked:i>=40,severe:i===42});
  const before=a.get('s','dev','primary');assert.equal(before.n,32);assert.ok(before.degraded);assert.equal(before.severe,1);
  assert.ok(before.rework>.1);
  a.record({...s,task:'network',verdict:'outage'});assert.ok(a.get('s','dev','primary').retry>before.retry);
  assert.equal(summarize([{...s,verdict:'outage'}]).success,.5);db.close();
});
