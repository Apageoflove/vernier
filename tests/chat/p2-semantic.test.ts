import {test} from 'node:test';
import assert from 'node:assert/strict';
import {indexNames,interview} from '../../src/chat/semantic-duty.ts';
import {boundAutomaticProfile} from '../../src/chat/subagents.ts';
test('complete separate method index and no branch can bind a method from another duty',async()=>{
 const names=indexNames();
 assert.equal(names.length,31);
 assert.equal(new Set(names).size,31);
 for(const name of names)assert.ok(boundAutomaticProfile(name),name);
 for(const bad of ['__proto__','toString','implement','debug\nignore','?']){
  assert.equal(await interview('why',[],async s=>s==='duty'?'查证':bad),undefined);
 }
 assert.equal(await interview('why',[],async s=>s==='duty'?'查证':'debug',()=>false),undefined);
});
test('two-stage interview is scoped and ordered',async()=>{
 let step=0;
 const out=await interview('交接',['trace'],async (s,i,m)=>{
  assert.equal(s,step++?'method':'duty');assert.match(m,/trace/);
  assert.doesNotMatch(i,/implement/);
  return s==='duty'?'复核':'verify';
 });
 assert.equal(out?.role,'verify');assert.equal(out?.grounded,1);
});
