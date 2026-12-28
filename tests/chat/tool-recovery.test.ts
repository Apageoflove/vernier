import assert from 'node:assert/strict';
import test from 'node:test';
import { ToolLoop, restoreAuthorizedTools } from '../../src/chat/tool-recovery.ts';

test('ABAB pauses on the fourth call, with stable argument ordering', () => {
  const loop = new ToolLoop();
  assert.equal(loop.check('grep',{q:'x',path:'a'}),undefined);
  assert.equal(loop.check('ls',{}),undefined);
  assert.equal(loop.check('grep',{path:'a',q:'x'}),undefined);
  assert.match(loop.check('ls',{})!,/A-B-A-B/);
});

test('first post-compaction round guards successful unchanged reads only', () => {
  const loop = new ToolLoop();
  loop.readSucceeded('doc', {path:'doc'}, 'v1');
  loop.compacted();
  loop.beginRound();
  assert.equal(loop.check('read',{path:'doc',offset:50},'doc','v1'),undefined);
  assert.equal(loop.check('read',{path:'doc'},'doc','v2'),undefined);
  assert.match(loop.check('read',{path:'doc'},'doc','v1')!,/压缩/);
  loop.beginRound();
  assert.equal(loop.check('read',{path:'doc'},'doc','v1'),undefined);
});

test('restore only available authorized names and suppress identical snapshots', () => {
  let active = ['forbidden','read'];
  const registry = {getActiveTools:()=>active,getAllTools:()=>['read','write','grep','forbidden'].map(name=>({name})),setActiveTools:(names:string[])=>{active=names;}};
  assert.deepEqual(restoreAuthorizedTools(registry,['read','grep']),{tools:['read','grep'],added:['grep'],removed:['forbidden']});
  assert.equal(restoreAuthorizedTools(registry,['read','grep']),undefined);
});
test('changing host read versions break the loop but a stuck watch still stops',()=>{
  const l=new ToolLoop();
  for(const version of ['v1','v2','v3','v4','v4'])assert.equal(l.check('read',{path:'log'},'log',version),undefined);
  assert.match(l.check('read',{path:'log'},'log','v4')!,/暂停/);
});
