// Compile the actual Svelte components in memory, exercising only offline host boundaries.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';

const dir=fileURLToPath(new URL('../../presentation/',import.meta.url));
const modules=process.env.TRUTINA_UI_MODULES||join(dir,'node_modules');
const require=createRequire(join(modules,'../package.json'));
const {JSDOM}=require('jsdom');
const {compile}=require('svelte/compiler');
const {build}=require('esbuild');
const bundles=new Map();

test('toolbar exposes only the current permission check and keeps a single row of primary controls when narrow',async t=>{
  const {w,H,by,d,tick}=await setup(t,main);H.composer.init();
  const menu=by('permission-menu');
  assert.equal(menu.querySelectorAll('[aria-checked=true]').length,1);
  assert.equal(menu.querySelectorAll('button[aria-checked=false] [data-check]:not([hidden])').length,0);
  assert.equal(menu.querySelectorAll('button[aria-checked=true] [data-check]:not([hidden])').length,1);
  const row=d.querySelector('.composer-bar');
  Object.defineProperty(row,'clientWidth',{value:180});
  w.__resize.forEach(cb=>cb());await tick();
  assert.ok(by('composer-tools').contains(by('btn-prompt-draft')));
  assert.ok(!by('composer-tools').contains(by('btn-send')));
  assert.ok(!by('composer-tools').contains(by('chip-permission')));
  assert.equal(d.querySelectorAll('#chip-model').length,1);
});

test('install at the script point preceding app commands, or before DOM, is safe and synchronously ready in init',async t=>{
  const {w,H,d,by}=await setup(t,"import {installComposer} from './composer-main.ts';window.install=installComposer;");
  const {current,project,running}=H;
  delete H.current;delete H.project;delete H.running;
  H.state.settings=null;
  w.install(H);
  Object.assign(H,{current,project,running});
  H.composer.init();
  assert.equal(by('input').isConnected,true);
  assert.equal(d.querySelectorAll('#composer').length,1);
  const late=await setup(t,"import {installComposer} from './composer-main.ts';const root=document.querySelector('#center');root.remove();installComposer(window.H);document.body.append(root);");
  late.H.composer.init();
  assert.ok(late.by('think-range'));
});

test('a real PNG clipboard transfer keeps equal-offset affinity, recovers after rejection, and sends no marker text',async t=>{
  const {w,d,H,by,tick,fire,key,sent}=await setup(t,main);
  const png=readFileSync(new URL('../../workbench/assets/favicon-32.png',import.meta.url));
  // jsdom has no bitmap decoder. Use PNG dimensions while exercising the real FileReader and wire encoder.
  w.createImageBitmap=async()=>({width:png.readUInt32BE(16),height:png.readUInt32BE(20),close(){}});
  H.composer.init();H.composer.setText('甲😀乙');
  const area=by('input'),box=by('attachments');
  area.setSelectionRange(3,3);
  /** Dispatch exactly the native file-plus-plain-text gesture. */
  async function paste(name,text=''){
    const event=new w.Event('paste',{cancelable:true,bubbles:true});
    Object.defineProperty(event,'clipboardData',{value:{files:[new w.File([png],name,{type:'image/png'})],getData:()=>text}});
    d.activeElement.dispatchEvent(event);
    assert.ok(event.defaultPrevented);
    for(let i=0;i<15&&box.querySelector('.att-processing');i++)await tick();
  }
  await paste('a.png');await paste('b.png');
  assert.equal(box.querySelectorAll('[data-att-id]').length,2);
  assert.equal(box.querySelector('[data-att-id] button').getAttribute('aria-label'),'移除 a.png');
  key(box,'ArrowLeft');
  const send=H.actions.send;
  H.actions.send=async()=>{throw new Error('离线');};
  key(box,'Enter');await tick();H.composer.focus();
  box.dispatchEvent(new w.InputEvent('beforeinput',{inputType:'insertText',data:'中',bubbles:true,cancelable:true}));
  assert.equal(area.value,'甲😀中乙');
  key(box,'z',{ctrlKey:true});H.composer.loadDraft('beta');H.composer.loadDraft('alpha');H.composer.focus();
  await paste('c.png','<b>原文</b>');
  assert.equal(box.querySelector('b'),null);
  assert.equal(area.value,'甲😀<b>原文</b>乙');
  H.actions.send=send;
  key(box,'Enter');await tick();
  assert.equal(sent[0][0],'甲😀<b>原文</b>乙');
  assert.deepEqual(Array.from(sent[0][1],x=>[x.name,x.textOffset]),[['a.png',3],['c.png',12],['b.png',12]]);
  assert.equal(sent[0][1][0].dataBase64,png.toString('base64'));
});

test('permission changes block submission until acknowledged, and async failures cannot overwrite the next draft',async t=>{
  const {H,by,d,key,tick,sent}=await setup(t,main);
  H.composer.init();H.composer.setText('甲草稿');
  let resolve;
  H.actions.patchCurrent=()=>new Promise(done=>resolve=done);
  d.querySelector('[data-permission=ask]').click();
  key(by('input'),'Enter');assert.equal(sent.length,0);
  resolve();await tick();
  let reject;
  H.actions.send=()=>new Promise((_done,fail)=>reject=fail);
  key(by('input'),'Enter');H.composer.loadDraft('beta');H.composer.setText('乙草稿');
  reject(new Error('离线'));await tick();
  assert.equal(by('input').value,'乙草稿');
  H.composer.loadDraft('alpha');assert.equal(by('input').value,'甲草稿');
});

const main="import {installComposer} from './composer-main.ts'; installComposer(window.H);";
test('mount is idempotent, preserves outside controls, protects IME and sends exact text with one-shot scope',async t=>{
  const {w,H,d,by,fire,key,sent,tick}=await setup(t,main);
  const original=by('input');H.composer.init();H.composer.init();
  assert.equal(d.querySelectorAll('#composer').length,1);
  assert.equal(original,by('input'));
  H.composer.loadDraft('alpha');
  original.value='  原文\n甲😀  ';fire(original,'input');
  assert.equal(w.sessionStorage.getItem('zh.v2.draft.alpha'),original.value);
  key(original,'Enter',{isComposing:true});key(original,'Enter',{keyCode:229});
  assert.equal(sent.length,0);
  by('scope-main').click();await tick();
  key(original,'Enter');await tick();
  assert.equal(sent.length,1);
  assert.equal(sent[0][0],'  原文\n甲😀  ');
  assert.equal(sent[0][4],'main');
  assert.equal(by('scope-main').checked,false);
  assert.equal(w.sessionStorage.getItem('zh.v2.draft.alpha'),null);
});

test('draft switch, failed send, model ladder and queue mode preserve host ownership',async t=>{
  const {H,state,d,by,fire,key,tick,sent,patched}=await setup(t,main);
  H.composer.init();H.composer.loadDraft('alpha');
  H.composer.setText('保留');H.composer.loadDraft('beta');assert.equal(by('input').value,'');
  H.composer.loadDraft('alpha');assert.equal(by('input').value,'保留');
  const send=H.actions.send;
  H.actions.send=async()=>{throw new Error('离线');};
  key(by('input'),'Enter');await tick();
  assert.equal(by('input').value,'保留');H.actions.send=send;
  const range=by('think-range');range.value='3';fire(range,'input');fire(range,'change');await tick();
  assert.equal(patched[0].thinking,'max');
  assert.match(by('think-slider').parentElement.textContent,/无官方算力凭据/);
  H.composer.openModelPicker();await tick();
  d.querySelector('.pop-search').value='文本';fire(d.querySelector('.pop-search'),'input');await tick();
  key(d.querySelector('.pop-search'),'Enter');await tick();
  assert.equal(patched[1].modelId,'plain');
  H.running=()=>true;state.settings.sendKey='ctrl-enter';H.composer.sync();
  d.querySelector('[data-delivery="followUp"]').click();
  key(by('input'),'Enter');assert.equal(sent.length,0);
  key(by('input'),'Enter',{ctrlKey:true});await tick();
  assert.equal(sent[0][2],'followUp');
});

test('local organizer adds only reviewed content and optimizer never sends a conversation message',async t=>{
  const {H,d,by,tick,fire,sent}=await setup(t,main);
  H.composer.init();H.composer.setText('原始');
  const calls=[];
  H.api.skillSettings=async(path,body)=>{calls.push([path,body]);return {reason:null,text:'建议',modelId:'vision'};};
  by('btn-prompt-draft').click();await tick();
  const dialog=d.querySelector('dialog[open]');
  const field=dialog.querySelector('textarea');field.value='仅本地';fire(field,'input');
  const buttons=[...dialog.querySelectorAll('.modal-actions button')];
  assert.ok(buttons[2].disabled);buttons[1].click();await tick();buttons[2].click();await tick();
  assert.equal(by('input').value,'原始\n\n边界\n仅本地');
  by('btn-undo-prompt-draft').click();await tick();
  assert.equal(by('input').value,'原始');
  by('btn-prompt-optimize').click();await tick();
  const model=by('prompt-optimize-model');model.value='vision';fire(model,'change');await tick();
  assert.equal(calls.length,0);
  by('prompt-optimize-generate').click();await tick();
  assert.equal(by('input').value,'原始');
  assert.equal(JSON.stringify(calls[0]),JSON.stringify(['prompt-optimize',{modelId:'vision',text:'原始',confirmBilling:true}]));
  by('prompt-optimize-apply').click();await tick();
  assert.equal(by('input').value,'建议');
  by('btn-undo-prompt-optimize').click();
  assert.equal(by('input').value,'原始');
  assert.equal(sent.length,0);
});

/** Bundle only the requested entry and its real imports, with no writes or old scripts. */
async function bundle(entry) {
  if(bundles.has(entry))return bundles.get(entry);
  const result=await build({stdin:{contents:entry,resolveDir:dir},bundle:true,write:false,logLevel:'silent',
    platform:'browser',nodePaths:[modules],conditions:['browser'],plugins:[{name:'components',setup(builder){
      builder.onLoad({filter:/\.svelte$/},({path})=>{
        const output=compile(readFileSync(path,'utf8'),{filename:path,generate:'client',runes:true,dev:false});
        assert.deepEqual(output.warnings.map(w=>w.message),[]);
        return {contents:output.js.code,resolveDir:dirname(path),loader:'js'};
      });
    }}]});
  const js=result.outputFiles[0].text;
  bundles.set(entry,js);
  return js;
}

/** Use browser event dispatch, replacing only host and missing platform endpoints. */
async function setup(t,entry) {
  const dom=new JSDOM('<main id="center"><div id="chat-view"><div id="chat"></div><div id="send-queue"></div><div id="turn-scope-status"></div><div id="read-only-notice"></div><div id="composer-wrap"><form id="composer"><textarea id="input"></textarea></form></div></div></main>',{runScripts:'outside-only',url:'https://workbench.invalid/'});
  const w=dom.window,d=w.document,by=id=>d.getElementById(id);
  t.after(()=>w.close());
  w.__resize=[];
  w.ResizeObserver=class {constructor(cb){w.__resize.push(cb);} observe(){} disconnect(){}};
  w.HTMLDialogElement.prototype.showModal=function(){this.open=true;};
  w.HTMLDialogElement.prototype.close=function(){this.open=false;this.dispatchEvent(new w.Event('close'));};
  const sent=[],patched=[],warnings=[];
  const state={currentId:'alpha',turns:[],draft:{},convs:new Map(),settings:{defaultModelId:'vision'},
    models:[{id:'vision',label:'本地视觉',vision:true,reasoning:true,supportedReasoningLevels:['low','high','max']},{id:'plain',label:'文本'}]};
  const conv={id:'alpha',origin:'user',project:'project'};
  const H=w.H={state,current:()=>conv,project:()=>conv.project,running:()=>false,
    base64Url:(data,mime)=>'data:'+mime+';base64,'+data,toast:message=>warnings.push(message),
    actions:{send:async(...args)=>sent.push(args),patchCurrent:async change=>{patched.push(change);Object.assign(conv,change);H.composer?.sync();}},
    api:{skillSettings:async()=>({selected:[]})},fmt:{base:s=>s.split('/').pop(),num:String},
    place(){},pushLayer(){return ()=>{};},icon:()=>d.createElement('i')};
  w.eval(await bundle(entry));
  const fire=(el,type,props={})=>el.dispatchEvent(new w.Event(type,{bubbles:true,cancelable:true,...props}));
  const key=(el,key,props={})=>el.dispatchEvent(new w.KeyboardEvent('keydown',{key,bubbles:true,cancelable:true,...props}));
  const tick=()=>new Promise(resolve=>setTimeout(resolve,5));
  return {w,d,by,H,sent,patched,warnings,fire,key,tick,state,conv};
}

test('inline rewind editor selects and removes a whole image, undoes, and disposes without touching main input',async t=>{
  const {w,d,by,key}=await setup(t,"import {bindInlineEdit} from './composer-editor.ts';window.bind=bindInlineEdit;");
  const area=d.createElement('textarea'),form=d.createElement('div');
  form.className='inline-edit';form.append(area);d.body.append(form);
  area.value='甲😀乙';by('input').value='保留';
  const item={kind:'image',textOffset:3,dataBase64:'AA==',mime:'image/png',name:'old.png'};
  const edit=w.bind(w.H,area,[item]);
  const box=form.querySelector('.inline-composer');
  assert.equal(box.getAttribute('contenteditable'),'true');
  assert.equal(box.querySelector('[data-att-id]').getAttribute('contenteditable'),'false');
  assert.equal(box.querySelector('.ordered-fragment').textContent,'甲😀');
  area.setSelectionRange(3,3);area.focus();
  key(box,'ArrowLeft',{shiftKey:true});
  assert.equal(box.querySelectorAll('[data-selected]').length,1);
  key(box,'Delete');
  assert.deepEqual([...edit.payload()],[]);
  key(area,'z',{ctrlKey:true});
  assert.equal(edit.payload()[0].textOffset,3);
  assert.equal(by('input').value,'保留');
  edit.dispose();
  assert.equal(form.querySelector('.attachments'),null);
  const protectedEdit=w.bind(w.H,area,[{kind:'video',videoRef:'protected'}]);
  assert.equal(protectedEdit.payload(),undefined);
  protectedEdit.dispose();
});

test('session queue rejects occupied recalls and applies the latest confirmed server withdrawal',async t=>{
  const {w,H,state,d,tick}=await setup(t,"import {mount,flushSync} from 'svelte';import Queue from './ComposerQueue.svelte';window.attach=props=>flushSync(()=>mount(Queue,{target:document.body,props}));");
  const row={id:'m',conversationId:'alpha',mode:'followUp',status:'queued',text:'甲',attachments:[]};
  const values=[];
  let reads=0;
  H.api.steerQueue=async()=>{reads++;return {entries:[{...row}]};};
  H.api.withdrawSteer=async()=>{row.status='withdrawn';row.text='最终原文';return {ok:true};};
  const queue=w.attach({H,restore:entry=>values.push(entry.text)});
  queue.sync(false,false);await tick();
  assert.equal(reads,0);
  state.settings.features={queueBar:true};
  queue.sync(false,true);await tick();
  const recall=d.querySelector('[data-steer-id] [data-command=recall]');
  assert.equal(recall.getAttribute('aria-disabled'),'true');
  recall.click();await tick();
  assert.equal(values.length,0);
  queue.sync(false,false);await tick();recall.click();await tick();
  assert.deepEqual(values,['最终原文']);
  assert.equal(d.querySelector('[data-steer-id]'),null);
});
