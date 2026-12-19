import {test} from 'node:test';
import assert from 'node:assert/strict';
import {methods,nativeClause,sensitiveWork} from '../../src/chat/native-methods.ts';
import {boundAutomaticProfile} from '../../src/chat/subagents.ts';
import {indexNames} from '../../src/chat/semantic-duty.ts';
test('all 31 signed sources have a short executable contract',()=>{
  assert.deepEqual(Object.keys(methods).sort(),indexNames().sort());
  assert.equal(Object.keys(methods).length,31);
  for(const name of indexNames()){
    const p=boundAutomaticProfile(name)!;
    assert.ok(p?.body);
    assert.ok(nativeClause(name).length<210);
    assert.ok(!nativeClause(name).includes(p.body));
  }
  assert.throws(()=>nativeClause('__proto__'));
  assert.ok(sensitiveWork('implement','双写乱序'));
  assert.ok(!sensitiveWork('explore','调用点'));
});