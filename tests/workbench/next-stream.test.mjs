// The same block ID may occur in two conversations. Snapshot supersession must cancel only its own work.
import test from 'node:test';
import assert from 'node:assert/strict';
import {paints} from '../../presentation/stream-paints.ts';
test('merges bursts, separates turns, supersedes stale deltas and disposes all pending frames',()=>{
 const frames=new Map(),seen=[];let id=0;
 const q=paints((turn,b)=>seen.push(turn.id+b.text),f=>{frames.set(++id,f);return id},n=>frames.delete(n));
 const tick=t=>{const list=Array.from(frames.values());frames.clear();for(const f of list)f(t)};
 const a={id:'a',blocks:[{id:'same',kind:'text',text:'1'}]},b={id:'b',blocks:[{id:'same',kind:'text',text:'m'}]};
 for(let i=0;i<1000;i++)q.queue(a,'same');q.queue(b,'same');
 assert.equal(frames.size,1);tick(20);assert.deepEqual(seen,['a1','bm']);
 a.blocks[0].text='2';q.queue(a,'same');q.queue(b,'same');q.cancel(b);tick(80);assert.equal(seen.length,2);
 tick(120);assert.deepEqual(seen,['a1','bm','a2']);q.queue(a,'same');q.cancel(a,'same');tick(300);assert.equal(seen.length,3);
 q.queue(a,'same');q.reset();assert.equal(frames.size,0);tick(500);assert.equal(seen.length,3);
});
