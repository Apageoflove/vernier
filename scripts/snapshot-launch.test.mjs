// Test the new immutable inventory before a launcher is installed. No desktop or user data is opened.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inventory, receipt, compileSources } from './snapshot-launch.mjs';
const hash='a'.repeat(64);
const files=['trutina.exe','resources/app.asar','resources/backend/harness/src/chat/engine.ts','resources/backend/harness/workbench/index.html'].map(name=>({name,hash,size:3}));
const manifest={buildId:hash,trustId:hash,components:{shell:hash,backend:hash,renderer:hash},files};
test('checks identity, components, duplicate names and unsafe file paths',()=>{
 assert.equal(inventory(manifest,hash).split('\n').filter(Boolean).length,4);
 assert.throws(()=>inventory(manifest,'b'.repeat(64)));
 for(const name of ['../t','A/./b','D:/s','x\\z','dir/CON','/foo','foo.','trutina.EXE','a\tb','x//y','trutina.exe/path']){
   assert.throws(()=>inventory({...manifest,files:[...files,{name,hash,size:1}]},hash),name);
 }
 assert.throws(()=>inventory({...manifest,components:{...manifest.components,renderer:'b'.repeat(64)}},hash));
 assert.throws(()=>inventory({...manifest,files:files.slice(1)},hash));
});
test('single-pass build holds verified handles through handshake and only admits exact receipts',()=>{
 const source=compileSources();assert.match(source,/n.Handle=h;/);assert.match(source,/Load\(Node root, Stream input\)/);
 const nonce='e'.repeat(32);assert.deepEqual(JSON.parse(receipt(manifest,nonce)),{buildId:hash,nonce,...manifest.components});
 assert.throws(()=>receipt(manifest,'bad'));
});
