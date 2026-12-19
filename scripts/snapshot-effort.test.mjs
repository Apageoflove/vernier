// Rendering a request must never turn a missing effort echo into an upstream guarantee.
import test from 'node:test';
import assert from 'node:assert/strict';
import { describeWire } from '../src/chat/host-boundary.ts';
test('request, transport and reply are distinct even with a high token count',()=>{
 const sample={requested:'max',resolved:'max',wire:'max',confirmed:null};
 assert.match(describeWire(sample,false),/待发送 max/);
 assert.match(describeWire(sample,true),/发出 max → 上游确认 未核实.*无法证实官方最高档/);
 assert.match(describeWire({...sample,resolved:'high',wire:'high'},true),/降级/);
 assert.match(describeWire({...sample,confirmed:'max'},true),/上游确认 max/);
 assert.doesNotMatch(describeWire({...sample,confirmed:'max'},true),/证实官方最高档/);
});
