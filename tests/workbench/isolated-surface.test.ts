// Drive the shipped Svelte bundle through its public event and a memory-only workbench adapter.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setImmediate } from 'node:timers/promises';
import vm from 'node:vm';

const root=fileURLToPath(new URL('../../',import.meta.url));
const modules=process.env.TRUTINA_UI_MODULES || join(root,'presentation','node_modules');
const {JSDOM}=createRequire(join(modules,'entry.cjs'))('jsdom');
/** Read only the generated local runtime artifacts. */
function asset(ext:string){return readFileSync(join(root,'workbench/isolated-plugins.'+ext),'utf8');}
const local={id:'desk',plugin:'sculta',revision:3,enabled:true,rate:0,limit:0};
const video={id:'film',plugin:'orchestral',revision:1,enabled:true,rate:5,limit:45,modelId:'local/video',endpoint:'https://media.invalid/jobs'};
/** No resources, server or desktop. Shim native dialog primitives outside jsdom's layout support. */
function fixture(t:test.TestContext) {
  const dom=new JSDOM('<!doctype html><body></body>',{url:'https://local.invalid/',runScripts:'outside-only',pretendToBeVisual:true});
  const w=dom.window, d=w.document;
  t.after(()=>{w.dispatchEvent(new w.Event('pagehide'));w.close();});
  Object.assign(w,{TextEncoder,TextDecoder});
  w.HTMLDialogElement.prototype.showModal=function(){this.open=true;};
  w.HTMLDialogElement.prototype.close=function(){this.open=false;this.dispatchEvent(new w.Event('close'));};
  const calls:any[]=[],files:any[]=[],revoked:string[]=[];
  let reject=false;
  const data:any={profiles:[local,video],jobs:[],artifacts:[],offline:false};
  w.H={api:{
    isolated:async(action:string,body:any)=>{
      calls.push({action,...JSON.parse(JSON.stringify(body))});
      if(action==='state') return structuredClone(data);
      if(reject) throw Object.assign(Error('private-password'),{status:409});
    },
    libraryFile:async(...args:string[])=>{files.push(args);return new Blob(['data'],{type:'image/png'});}
  }};
  w.URL.createObjectURL=()=> 'blob:local-preview';
  w.URL.revokeObjectURL=(url:string)=>revoked.push(url);
  new vm.Script(asset('js')).runInContext(dom.getInternalVMContext());
  /** Start an independent invocation, just as the presentation entry does. */
  async function open(mode='settings',conversationId:string|null='one'){
    w.dispatchEvent(new w.CustomEvent('trutina-library',{detail:{mode,conversationId}}));
    await setImmediate();
  }
  /** Fail with the missing public label instead of an opaque jsdom TypeError. */
  function get(selector:string){
    const el=d.querySelector(selector);assert.ok(el,selector);return el;
  }
  /** Activate the same named button a keyboard user can select. */
  async function click(text:string){
    const button=Array.from(d.querySelectorAll('button')).find((b:any)=>b.textContent.trim()===text) as HTMLButtonElement;
    assert.ok(button,text);assert.ok(!button.disabled,text);button.click();await setImmediate();
  }
  /** Simulate a completed field edit. */
  function edit(selector:string,value:string){
    const field=get(selector);field.value=value;field.dispatchEvent(new w.Event('input',{bubbles:true}));
    field.dispatchEvent(new w.Event('change',{bubbles:true}));
  }
  return {w,d,calls,files,revoked,data,open,click,get,edit,conflict:()=>{reject=true;}};
}
test('closed entry is inert, local and CSP-compatible; missing or changed conversations never reuse a client',async t=>{
  const {w,d,calls,open,click}=fixture(t);
  assert.equal(d.querySelector('dialog'),null);assert.equal(calls.length,0);
  assert.doesNotMatch(asset('js'),/\beval\(|new Function\(|\bfetch\(|XMLHttpRequest|localStorage|sessionStorage|new EventSource/);
  assert.doesNotMatch(asset('css'),/url\(|@import/);
  assert.match(asset('css'),/data-theme/);
  await open('library',null);assert.match(d.body.textContent,/会话/);assert.equal(calls.length,0);
  await click('关闭');assert.equal(d.querySelector('dialog'),null);
  await open('library');await open('settings','two');
  assert.equal(d.querySelectorAll('dialog[open]').length,1);
  assert.deepEqual(calls,[{action:'state',conversationId:'one'},{action:'state',conversationId:'two'}]);
  w.dispatchEvent(new w.Event('harness:current-conversation'));await setImmediate();
  assert.equal(d.querySelector('dialog'),null);
});
test('settings create, copy disabled, edit against the opened revision, recover conflicts and confirm deletion',async t=>{
  const f=fixture(t);
  await f.open();
  await f.click('新建配置');
  f.edit('[name=profileId]','drawing');
  await f.click('保存配置');
  assert.deepEqual(f.calls.at(-2),{action:'configure',conversationId:'one',revision:0,
    config:{id:'drawing',plugin:'sculta',enabled:false,rate:0,limit:0}});
  assert.equal(f.calls.at(-1).action,'state');
  await f.click('复制');f.edit('[name=profileId]','second');await f.click('保存配置');
  assert.equal(f.calls.at(-2).config.enabled,false);
  await f.click('禁用');assert.equal(f.calls.at(-2).revision,3);
  assert.equal(f.calls.at(-2).config.enabled,false);
  await f.click('删除');assert.notEqual(f.calls.at(-2).action,'remove');
  await f.click('确认删除');assert.deepEqual(f.calls.at(-2),{action:'remove',conversationId:'one',id:'desk',revision:3});
  await f.click('编辑');f.conflict();f.data.profiles[0]={...local,revision:4};
  await f.click('保存配置');
  assert.equal(f.calls.at(-2).revision,3);
  assert.equal(f.calls.at(-1).action,'state');
  assert.match(f.d.body.textContent,/冲突/);assert.doesNotMatch(f.d.body.textContent,/private-password/);
  await f.click('载入最新修订');await f.click('保存配置');assert.equal(f.calls.at(-2).revision,4);
});

const shot={id:'a',seconds:3,prompt:'pan'}, cut={id:'b',seconds:2,prompt:'sun'};
const pending={id:'q',profile:'film',plugin:'orchestral',profileRevision:1,revision:6,state:'awaiting_approval',
  cost:25,spent:null,completed:0,total:0,phase:'review',attempt:0,created:1,artifacts:[],conversationId:'one',input:{shots:[shot,cut]}};
test('Sculta sends only the Pipe proposal, then an explicit zero-cost approval, even offline',async t=>{
  const f=fixture(t);
  f.data.offline=true;await f.open('library');
  await f.click('新建任务');await f.click('填入示例');
  f.edit('[name=scene]','flange');f.edit('[name=baseRevision]','2');
  await f.click('提交审核');
  const sent=f.calls.at(-2);
  assert.equal(sent.action,'propose');assert.equal(sent.proposal.profile,'desk');
  assert.ok(sent.proposal.requestId);assert.deepEqual(sent.proposal.input,
    {code:'flange=box(40,20,4)|cut(cyl(5,10))',scene:'flange',baseRevision:2});
  f.data.jobs=[{...pending,plugin:'sculta',profile:'desk',profileRevision:3,input:sent.proposal.input,cost:0}];
  await f.click('刷新');await f.click('查看审核');
  assert.match(f.d.body.textContent,/flange=box/);
  assert.equal(f.d.querySelector('input[type=password]'),null);
  assert.ok(!f.calls.some(c=>c.action==='approve'));
  await f.click('批准本地执行');
  assert.deepEqual(f.calls.at(-2),{action:'approve',conversationId:'one',id:'q',revision:6,amount:0});
});
test('one-use video authorization and inquiry never store a key, resubmit or hide the quoted amount',async t=>{
  const f=fixture(t);f.data.jobs=[pending];await f.open('library');
  await f.click('查看审核');
  assert.match(f.d.body.textContent,/media.invalid/);assert.match(f.d.body.textContent,/\$0\.000025/);
  await f.click('确认授权并执行');assert.equal(f.calls.length,1);
  const key=f.get('input[type=password]');key.value='one-use';
  await f.click('确认授权并执行');
  assert.equal(key.value,'');
  assert.deepEqual(f.calls.at(-2),{action:'approve',conversationId:'one',id:'q',revision:6,amount:25,key:'one-use'});
  assert.equal(f.calls.at(-1).action,'state');
  f.data.jobs=[{...pending,state:'reconciliation_required',revision:7}];
  await f.click('刷新');await f.click('对账');
  f.edit('input[type=password]','query-only');
  await f.click('仅查询账单');
  assert.deepEqual(f.calls.at(-2),{action:'reconcile',conversationId:'one',id:'q',revision:7,key:'query-only'});
  assert.equal(f.calls.at(-1).action,'state');assert.doesNotMatch(f.d.body.innerHTML,/one-use|query-only/);
  assert.equal(f.w.localStorage.length+f.w.sessionStorage.length,0);
  f.data.offline=true;await f.click('刷新');
  assert.equal(f.d.querySelector('input[type=password]'),null);assert.match(f.d.body.textContent,/离线/);
});
test('video editor preserves every other ordered shot, creates new plans and requests cancellation with live revision',async t=>{
  const f=fixture(t);
  f.data.jobs=[{...pending,state:'succeeded',spent:25}];
  await f.open('library');await f.click('重做镜头');
  f.edit('[name=prompt]','new');
  await f.click('提交审核');
  assert.deepEqual(f.calls.at(-2).proposal.input,{shots:[{...shot,prompt:'new'},cut],baseJobId:'q',redoShotId:'a'});
  await f.click('新建任务');f.edit('[name=profile]','film');await setImmediate();
  await f.click('添加镜头');f.edit('.ip-shot + .ip-shot [name=prompt]','plan');
  await f.click('移除镜头');await f.click('提交审核');
  assert.equal(f.calls.at(-2).proposal.input.shots[0].prompt,'plan');
  assert.equal(f.calls.at(-2).proposal.input.baseJobId,undefined);
  f.data.jobs=[{...pending,state:'running',phase:'shots',revision:9,completed:1,total:2}];
  await f.click('刷新');
  assert.equal(f.get('progress').position,.5);
  await f.click('取消任务');await f.click('确认取消');
  assert.deepEqual(f.calls.at(-2),{action:'cancel',conversationId:'one',id:'q',revision:9});
});

test('selecting another redo target discards only the edit to the unselected shot',async t=>{
  const f=fixture(t);
  f.data.jobs=[{...pending,state:'succeeded',spent:25}];
  await f.open('library');await f.click('重做镜头');
  f.edit('[name=prompt]','unused');f.edit('[name=redoShotId]','b');await setImmediate();
  f.edit('[name=prompt]','new second');await f.click('提交审核');
  assert.deepEqual(f.calls.at(-2).proposal.input,{shots:[shot,{...cut,prompt:'new second'}],baseJobId:'q',redoShotId:'b'});
});
test('one verified GLB or quad image is requested on demand, safe downloads and URLs are scoped to the dialog',async t=>{
  const f=fixture(t);
  const png={id:'quad',jobId:'q',plugin:'sculta',format:'png',bytes:4,sha256:'a'.repeat(64)};
  f.data.artifacts=[png,{...png,id:'model',format:'glb'},{...png,id:'foreign',jobId:'elsewhere'}];
  f.data.jobs=[{...pending,profile:'desk',plugin:'sculta',profileRevision:3,input:{scene:'box',baseRevision:0},
    state:'succeeded',cost:0,spent:0,artifacts:['quad','model']}];
  let saved='';
  f.w.HTMLAnchorElement.prototype.click=function(){saved=this.download;};
  await f.open('library');assert.equal(f.files.length,0);
  await f.click('查看四视图');assert.deepEqual(f.files,[['one','quad']]);
  assert.equal(f.get('img').src,'blob:local-preview');
  await f.click('关闭预览');assert.deepEqual(f.revoked,['blob:local-preview']);
  await f.click('下载 PNG');assert.ok(saved.endsWith('.png'));
  await f.click('3D 预览');
  assert.deepEqual(f.files.at(-1),['one','model']);assert.match(f.d.body.textContent,/四视图/);
  await f.click('查看四视图');await f.click('关闭');
  assert.ok(f.revoked.length>=3);assert.ok(f.files.every(([,id])=>id!=='foreign'));
});
test('a late video response cannot trigger a download after dismissal, and an unconfirmed task cannot expose a file',async t=>{
  const f=fixture(t);
  const file={id:'video',jobId:'q',plugin:'orchestral',format:'mp4',bytes:4,sha256:'b'.repeat(64)};
  f.data.jobs=[{...pending,artifacts:['video']}];f.data.artifacts=[file];
  await f.open('library');
  assert.doesNotMatch(f.d.body.textContent,/下载 MP4/);
  f.data.jobs=[{...pending,artifacts:['video'],state:'succeeded',spent:25}];await f.click('刷新');
  f.w.H.api.libraryFile=async()=>new Blob(['data'],{type:'video/mp4'});
  await f.click('播放视频');assert.equal(f.get('video').src,'blob:local-preview');
  await f.click('关闭预览');
  const deferred=Promise.withResolvers<Blob>();let clicks=0;
  f.w.H.api.libraryFile=()=>deferred.promise;
  f.w.HTMLAnchorElement.prototype.click=()=>{clicks++;};
  await f.click('下载 MP4');await f.click('关闭');deferred.resolve(new Blob(['data'],{type:'video/mp4'}));
  await setImmediate();assert.equal(clicks,0);
});

test('stale authorization and dismissal clear the real password field before detaching it',async t=>{
  const f=fixture(t);f.data.jobs=[pending];await f.open('library');
  await f.click('查看审核');
  const stale=f.get('input[type=password]');stale.value='sensitive';
  f.data.jobs=[{...pending,revision:8,cost:30}];await f.click('刷新');
  assert.equal(stale.value,'');assert.equal(f.d.querySelector('input[type=password]'),null);
  assert.match(f.d.body.textContent,/已更新/);
  await f.click('返回列表');await f.click('查看审核');
  const field=f.get('input[type=password]');field.value='unused';
  await f.click('关闭');assert.equal(field.value,'');
  assert.ok(f.calls.every(c=>c.action==='state'));
});
test('reject secret-bearing service query locally, preserve a fresh form and serialize only a validated HTTPS endpoint',async t=>{
  const f=fixture(t);await f.open();await f.click('新建配置');
  f.edit('[name=plugin]','orchestral');await setImmediate();
  f.edit('[name=profileId]','clip');f.edit('[name=modelId]',video.modelId);
  f.edit('[name=endpoint]',video.endpoint+'?token=secret');f.edit('[name=rate]','5');f.edit('[name=limit]','45');
  await f.click('保存配置');assert.equal(f.calls.length,1);assert.doesNotMatch(f.d.body.textContent,/secret/);
  f.edit('[name=endpoint]',video.endpoint);await f.click('保存配置');
  assert.deepEqual(f.calls.at(-2),{action:'configure',conversationId:'one',revision:0,
    config:{id:'clip',modelId:video.modelId,enabled:false,plugin:'orchestral',endpoint:video.endpoint,rate:5,limit:45}});
});
