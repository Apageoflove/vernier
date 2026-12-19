// A shell may show verified pixels but must not start unverified code just because a marker appeared.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {awaitInventory} from '../desktop/backend.js';
import {compileSources} from './snapshot-launch.mjs';
const challenge='a'.repeat(64),pin=createHash('sha256').update(challenge).digest('hex');
test('shell releases only on the preimage held by the verifying process',async()=>{
 let calls=0;
 await awaitInventory(pin,()=>++calls===1?undefined:challenge,1000);
 assert.equal(calls,2);
 await assert.rejects(()=>awaitInventory(pin,()=>'',5),/超时/);
 for(const fake of ['ok',pin,'b'.repeat(64),challenge+'\n'])await assert.rejects(()=>awaitInventory(pin,()=>fake,100),/无效/);
 await assert.rejects(()=>awaitInventory(pin,()=>undefined,5),/超时/);
 await assert.rejects(()=>awaitInventory('bad',()=>challenge),/无效/);
});
test('checked handles are not reopened when shell and dependency verification overlap',()=>{
 const source=compileSources();
 assert.match(source,/ScanInOrder\(\)/);
 assert.match(source,/index=Interlocked.Increment\(ref cursor\)-1\)<batch.Count/);
 assert.match(source,/finally \{ n.Handle=h; \}/);
});
