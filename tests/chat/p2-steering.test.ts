import {test} from 'node:test';
import assert from 'node:assert/strict';
import {advance,begin,finish,settle,changes,outline,sideQuestion} from '../../src/chat/living-goals.ts';
import {reconcile} from '../../src/chat/steer-queue.ts';
const cases=['把导出改为打印','另外加入预览','全程只读','现在进度如何？','紧急：先修登录','把导出改为打印，另外加入预览，必须离线'];
const receipt='b'.repeat(64);
test('360 fixed sequences through saved checkpoints',()=>{
 for(let n=0;n<360;n++){
  const msg=cases[n%6]!,id=String(n),s=advance(begin(),'start','导出；统计');
  const t=advance(s,id,msg);
  assert.deepEqual(advance(t,id,msg),t);
  assert.equal(t.nodes.some(g=>g.text==='统计'&&g.state!=='void'),true);
  switch(n%6){
   case 0:assert.equal(t.nodes[0]?.state,'void');break;
   case 1:assert.equal(t.nodes.length,3);break;
   case 2:assert.equal(t.rules.length,1);break;
   case 3:assert.equal(sideQuestion(msg),true);assert.deepEqual(t,s);break;
   case 4:assert.equal(t.focus,id+'.0');break;
   case 5:assert.equal(t.nodes[0]?.state,'void');assert.equal(t.nodes.length,4);assert.equal(t.rules.length,1);break;
  }
  assert(!finish(t,t.epoch,0));
  let a=JSON.parse(JSON.stringify(t));
  while(a.focus)a=settle(a,a.epoch,a.focus,receipt);
  assert.equal(finish(a,t.epoch,0),true);
  assert.equal(finish(a,t.epoch,1),false);
  assert.equal(finish(a,t.epoch-1,0),false);
  if(n%6===4)assert.equal(settle(t,t.epoch,t.focus!,receipt).focus,'start.0');
 }
});
test('1000 seeded interleavings preserve every new goal and reject stale proof',()=>{
 let seed=119703;
 const rand=()=>seed=(Math.imul(1664525,seed)+1013904223)>>>0;
 for(let i=0;i<1000;i++){
  let s=advance(begin(),'root','构建');
  const ids=new Set(['root.0']);
  for(let k=0;k<12;k++){
   const n=rand()%6,id='r'+k;
   if(n===0){s=JSON.parse(JSON.stringify(s));continue}
   if(n===1&&s.focus){ids.delete(s.focus);s=settle(s,s.epoch,s.focus,receipt);continue}
   if(n===2){assert.deepEqual(settle(s,s.epoch-1,s.focus??'',receipt),s);continue}
   const text=(n===3?'紧急：':'新增')+k;
   s=advance(s,id,text);ids.add(id+'.0');
   assert.deepEqual(advance(s,id,text),s);
   assert.equal(finish(s,s.epoch,0),false);
  }
  assert.deepEqual(new Set(s.nodes.filter(g=>g.state==='open').map(g=>g.id)),ids);
  while(s.focus)s=settle(s,s.epoch,s.focus,receipt);
  assert(finish(s,s.epoch,0));
 }
});
test('quotes, ambiguous corrections and stale approvals fail closed',()=>{
 const s=advance(begin(),'a','修改导出；修改导入');
 const t=advance(s,'b','改为打印');
 assert(t.conflicts.length);assert(!finish(t,t.epoch,0));
 assert(!sideQuestion('现在进度如何？另外请修复'));
 assert.equal(changes('请解释“改成绿色，另外增加一项”').length,1);
 assert.equal(settle(s,s.epoch,s.focus!,'PASS').focus,s.focus);
 assert.match(outline(t),/待确认/);
});
test('duplicate expanded messages keep the last pending occurrence',()=>{
 const entries=['1','2','3'].map(id=>({id,status:'delivered',mode:'steer',expanded:'same'} as const));
 assert.deepEqual(reconcile(entries as any,['same'],[]).acknowledged.map(e=>e.id),['1','2']);
});
