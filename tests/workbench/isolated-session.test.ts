// Verify single-flight mutations, scoped state refreshes and the lifetime of a closed library.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { session } from '../../presentation/library-session.ts';

const idle={profiles:[],jobs:[],artifacts:[],offline:false};
const running={...idle,jobs:[{conversationId:'one',state:'running'}]};
test('only active work polls every two seconds and stops immediately after closure',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let state=running,reads=0;
  const client=session('one',{isolated:async(name,body)=>{
    assert.equal(name,'state');assert.deepEqual(body,{conversationId:'one'});return state;
  }},()=>{reads++;},assert.fail);
  await client.refresh();
  t.mock.timers.tick(1999);await setImmediate();assert.equal(reads,1);
  state={...running,jobs:[{conversationId:'one',state:'cancelling'}]};
  t.mock.timers.tick(1);await setImmediate();assert.equal(reads,2);
  state={...running,jobs:[]};t.mock.timers.tick(2000);await setImmediate();assert.equal(reads,3);
  t.mock.timers.tick(5000);await setImmediate();assert.equal(reads,3);
  state=running;await client.refresh();
  client.close();t.mock.timers.tick(5000);await setImmediate();assert.equal(reads,4);
});
test('a failed write refreshes without retrying, leaking service messages or accepting a second click',async()=>{
  const calls:string[]=[],errors:string[]=[];
  const client=session('one',{isolated:async(action,body)=>{
    calls.push(action);assert.equal(body.conversationId,'one');
    if(action!=='state')throw Object.assign(Error('private'),{status:409});
    return idle;
  }},()=>{},msg=>errors.push(msg));
  const results=await Promise.all([client.write('remove',{id:'test',revision:3}),client.write('remove',{id:'test',revision:3})]);
  assert.deepEqual(results,[false,false]);
  assert.deepEqual(calls,['remove','state']);assert.match(errors.join(''),/冲突/);assert.doesNotMatch(errors.join(''),/private/);
  client.close();
});
test('late reads cannot supersede a mutation or populate a different conversation',async()=>{
  const deferred=Promise.withResolvers<unknown>();
  let first=true,changes=0;
  const client=session('one',{isolated:async(action,body)=>{
    assert.equal(body.conversationId,'one');
    if(first){first=false;return deferred.promise;}
    return action==='state'?idle:{};
  }},()=>{changes++;},assert.fail);
  const early=client.refresh();
  assert.equal(await client.write('cancel',{id:'active',revision:2}),true);
  deferred.resolve(running);await early;assert.equal(changes,1);
  const last=client.refresh(); client.close();await last;assert.equal(changes,1);
  await client.refresh();assert.equal(changes,1);
});
