// Exercise the read, native insertion, acknowledgement and guarded cleanup sequence without a live desktop.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import vm from 'node:vm';
import {probeEditor} from '../desktop/backend.js';
const origin='http://127.0.0.1:17321',id='aa'.repeat(32);
/** Browser stand-in with an independent rendering surface and no send action. */
function surface(text=''){
 const context={window:{},document:{},location:{origin},badge:{dataset:{verified:'true'},textContent:id.slice(0,8)}};
 const input={value:text,focus(){context.document.activeElement=input},checkVisibility:()=>true};
 const button={disabled:true,checkVisibility:()=>true};
 let writes=0;
 const H={state:{settings:{},connected:true},composer:{isEmpty:()=>!input.value,setText(s){input.value=s;button.disabled=!s;}}};
 context.window.H=H;
 context.document.getElementById=key=>({input,'build-fingerprint':context.badge,'btn-send':button})[key];
 const wc={getURL:()=>origin+'/',executeJavaScript:async code=>vm.runInNewContext(code,context),
   async insertText(s){writes++;assert.equal(context.document.activeElement,input);H.composer.setText(s)}};
 return {wc,H,input,button,context,count:()=>writes};
}
test('only a verified, blank offline window can be timed, and no draft text leaves the renderer',async()=>{
 const f=surface(),log=await probeEditor(f.wc,origin,id,400);
 assert.equal(f.count(),1);
 assert.equal(f.input.value,'');
 assert.ok(f.button.disabled);
 assert.equal(log.badge,id.slice(0,8));
 assert.ok(log.input<=log.send&&log.send<=log.cleared);
 assert.deepEqual(Object.keys(log).sort(),['badge','cleared','input','send']);
});
test('occupied, disconnected, unverified or navigated renderers never receive input',async()=>{
 for(const prepare of [f=>f.input.value='private',f=>f.context.badge.textContent='wrong',f=>f.wc.getURL=()=>origin+'/else',f=>f.H.state.connected=false]){
   const f=surface();prepare(f);const before=f.input.value;
   await assert.rejects(()=>probeEditor(f.wc,origin,id,45),/timing/);
   assert.equal(f.count(),0);assert.equal(f.input.value,before);
 }
});
test('a stale or changed draft cannot be cleared, and a blocked send never yields success',async()=>{
 for(const changed of [true,false]){
  const f=surface();
  f.wc.insertText=async s=>{f.input.value=changed?s+'other':s};
  await assert.rejects(()=>probeEditor(f.wc,origin,id,70),/timing/);
  assert.equal(f.input.value.endsWith('other'),changed);
  if(!changed)assert.equal(f.input.value,'');
 }
});
