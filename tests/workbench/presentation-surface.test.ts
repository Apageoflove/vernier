// Run Svelte against an isolated in-memory UI when the standalone build dependencies are available.
import assert from 'node:assert/strict';
import test from 'node:test';
import {providerCopy,cronCopy} from '../../presentation/copies.ts';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
const root=fileURLToPath(new URL('../../',import.meta.url));
const modules=process.env.TRUTINA_UI_MODULES || join(root,'presentation','node_modules');
const standalone=createRequire(join(modules,'entry.cjs'));
/** Create the real local entry with no resource loading and a fake layout engine only. */
function fixture(){
  const {JSDOM}=standalone('jsdom');
  const asset=(name:string)=>readFileSync(join(root,'workbench',name),'utf8');
  const dom=new JSDOM(asset('index.html'),{url:'https://workbench.invalid/',runScripts:'outside-only',pretendToBeVisual:true});
  const w=dom.window,d=w.document;
  const id=(name:string)=>d.getElementById(name);
  let measure=()=>{};
  w.ResizeObserver=class {callback:()=>void;constructor(callback:()=>void){this.callback=callback} observe(node:HTMLElement){if(node.classList?.contains('composer-bar'))measure=this.callback;} disconnect(){} };
  w.structuredClone=structuredClone;
  w.HTMLDialogElement.prototype.showModal=function(){this.open=true;};
  w.H={layout:{},api:{},state:{turns:[],draft:{},models:[],convs:new w.Map(),settings:{},currentId:null},project:()=>'',current:()=>null,running:()=>false,
    fmt:{num:String,base:String},icon:()=>d.createElementNS('http://www.w3.org/2000/svg','svg')};
  w.eval(asset('workspace.js'));
  w.measureToolbar=()=>measure();
  Object.defineProperty(id('app'),'clientWidth',{value:1440,configurable:true});
  Object.defineProperty(d.querySelector('.composer-bar'),'clientWidth',{value:145,configurable:true});
  d.documentElement.style.setProperty('--trutina-css','1');
  w.localStorage.setItem('zh.v2.right','1');
  w.localStorage.setItem('zh.v2.rightW','373');
  w.eval(asset('presentation.js'));
  assert.equal(w.H.presentation.activate(id('app')),true);
  return {dom,w,d,id,asset};
}
test('real compiled review, keyboard resize, badge and single-editor controls',async()=>{
  const {dom,w,d,id}=fixture();
  try {
    const input=id('input');
    input.value='原始草稿';
    id('resize-right').dispatchEvent(new w.KeyboardEvent('keydown',{key:'End'}));
    assert.equal(id('app').style.getPropertyValue('--right-w'),'712px');
    assert.equal(w.localStorage.getItem('zh.v2.rightW'),'373');
    id('review-focus').click();
    assert.equal(id('center').inert,true);
    assert.equal(id('app').style.getPropertyValue('--right-w'),'1440px');
    w.dispatchEvent(new w.KeyboardEvent('keydown',{key:'Escape'}));
    assert.equal(id('center').inert,false);
    assert.equal(id('input').value,'原始草稿');
    id('btn-collapse-left').click();
    const badge=id('build-fingerprint');
    const shell=id('app');
    const checkFooter=()=>{
      assert.equal(shell.classList.contains('rail'),true);
      assert.equal(shell.style.getPropertyValue('--left-w'),'48px');
      assert.equal(badge.previousElementSibling,id('conn'));
      assert.equal(badge.closest('.sidebar-foot'),d.querySelector('.sidebar-foot'));
      assert.equal(d.querySelectorAll('#build-fingerprint').length,1);
      assert.equal(id('build-fingerprint'),badge);
    };
    checkFooter();
    // Only a fully hidden drawer moves the badge to the header. Exercise both transitions.
    const resize=(width:number)=>{
      Object.defineProperty(shell,'clientWidth',{value:width,configurable:true});
      w.H.layout.toggleRight(false,false);
    };
    resize(480);
    assert.equal(shell.style.getPropertyValue('--left-w'),'0px');
    assert.equal(id('build-fingerprint').previousElementSibling,id('btn-open-left'));
    resize(1440);
    checkFooter();
    assert.equal(id('input').value,'原始草稿');
    w.measureToolbar();await new Promise(resolve=>setImmediate(resolve));
    assert.equal(id('btn-composer-tools').getAttribute('aria-label'),'附件与发送选项');
    assert.equal(id('btn-composer-tools').title,'附件与发送选项');
    assert.equal(id('permission-menu').querySelectorAll('button').length,4);
    // The route and its effort stay inline even when secondary actions collapse.
    for (const name of ['chip-model','thinking-menu']) {
      const button=id(name);
      assert.equal(d.querySelectorAll('#'+name).length,1);
      assert.equal(id('composer-tools').contains(button),false);
      assert.ok(button.closest('.composer-bar .bar-left'));
      assert.ok(button.querySelector('.route-label').textContent.trim());
    }
    assert.match(id('chip-model').textContent,/暂无可用模型/);
    assert.equal(d.querySelectorAll('#input').length,1);
    assert.equal(d.querySelectorAll('#btn-send').length,1);
    assert.equal(id('composer-tools').contains(id('btn-send')),false);
    assert.equal(id('composer-tools').contains(id('btn-attach')),true);
    assert.equal(id('add-file').getAttribute('aria-label'),'添加附件');
    w.H.settings.open('permissions');
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(Array.from(d.querySelectorAll('dialog.settings .set-card:first-of-type .row button'),(el:any)=>el.textContent),
      ['本项目的授权与学习偏好','撤销本会话授权']);
  } finally {dom.window.close();}
});
test('renderable projection components are mounted only when requested',async()=>{
  const {dom,w}=fixture();
  try {
    assert.equal(typeof w.H.presentation.reviewFile,'function');
    const target=w.document.createElement('div');
    target.innerHTML='<div class="patch"><div class="pl del">-before</div><div class="pl add">+after</div><div class="pl hunk">@@</div></div>';
    w.H.presentation.reviewFile(target,'conversation-1/turn-1/change-1');
    target.querySelector('[data-split]').click();
    // A split mounts child components in a second Svelte microtask. Check the
    // settled projection before closing JSDOM so its document is still alive.
    await new Promise<void>(resolve=>setImmediate(resolve));
    assert.equal(target.querySelector('.patch').classList.contains('side-by-side'),true);
    const [removed,added]=target.querySelectorAll('.pl');
    assert.equal(removed.style.gridRow,added.style.gridRow);
    assert.equal(removed.style.gridColumn,'1');
    assert.equal(added.style.gridColumn,'2');
    assert.equal(w.H.presentation.activity({blocks:[{kind:'tool',status:'error'},{kind:'approval',decision:'pending'}]}).urgent,true);
  } finally {dom.window.close();}
});
test('mission dashboard counts approval, error, question and missing cost independently',async()=>{
  const {dom,w}=fixture();
  try {
    const target=w.document.createElement('div');
    w.H.presentation.dashboard(target,[{state:'failed',approvals:[],questions:[{}]},{state:'running',approvals:[{},{}],questions:[]}]);
    await Promise.resolve();
    assert.match(target.textContent,/待审批\s*2/);
    assert.match(target.textContent,/待回答\s*1/);
    assert.match(target.textContent,/异常\s*1/);
    assert.match(target.textContent,/最近轮次费用\s*—/);
    const row={state:'done',turnId:'t1',approvals:[],questions:[]};
    w.H.presentation.dashboard(target,[row]);
    await Promise.resolve();
    assert.match(target.textContent,/最近轮次费用\s*暂无计价/);
    w.H.presentation.dashboard(target,[{...row,billing:{costs:[{currency:'CNY',amount:0}],missing:0}}]);
    await Promise.resolve();
    assert.match(target.textContent,/最近轮次费用\s*￥0/);
    w.H.presentation.dashboard(target,[]);
    await Promise.resolve();
    assert.match(target.textContent,/待审批\s*0/);
    assert.equal(target.querySelectorAll('.mission-summary').length,1);
  } finally {dom.window.close();}
});
test('settings resource edits are staged before save',async()=>{
  const {dom,w}=fixture();
  try {
    const submitted:any[]=[];
    w.H.state.settings={commandAllowlist:['npm test'],protectedRoots:['E:\\fixed']};
    w.H.state.protectedRootsFloor=['E:\\fixed'];
    w.H.applyAppearance=()=>{};
    w.H.composer.sync=()=>{};
    w.H.api.bootstrap=async()=>({settings:w.H.state.settings});
    w.H.api.settings=async(patch:any)=>{
      if(patch.protectedRoots)throw new w.Error('保存失败，已保留草稿');
      submitted.push(patch);
      return {...w.H.state.settings,...patch};
    };
    w.H.settings.open('permissions');
    await new Promise(resolve=>setImmediate(resolve));
    const [box,protectedBox]=w.document.querySelectorAll('dialog.settings .resource-editor');
    box.querySelector('[data-add]').click();
    await Promise.resolve();
    const last=box.querySelectorAll('input')[1];
    last.value='npm test';
    last.dispatchEvent(new w.Event('input',{bubbles:true}));
    await Promise.resolve();
    assert.equal(box.querySelector('[data-commit]').disabled,true);
    last.value='node --version';
    last.dispatchEvent(new w.Event('input',{bubbles:true}));
    await Promise.resolve();
    assert.equal(submitted.length,0);
    box.querySelector('[data-commit]').click();
    // The save promise crosses the test and the mounted window before Svelte flushes busy=false.
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(box.querySelector('[data-remove]').disabled,false);
    assert.equal(JSON.stringify(submitted),JSON.stringify([{commandAllowlist:['npm test','node --version']}]));
    box.querySelector('[data-remove]').click();
    await Promise.resolve();
    assert.equal(box.querySelectorAll('input').length,1);
    box.querySelector('[data-reset]').click();
    await Promise.resolve();
    assert.equal(box.querySelectorAll('input').length,2);
    protectedBox.querySelector('[data-add]').click();
    await Promise.resolve();
    const input=protectedBox.querySelector('input');
    for (const [path,invalid] of [['relative',true],['E:/fixed',true],['E:/sample',false]]) {
      input.value=path;
      input.dispatchEvent(new w.Event('input',{bubbles:true}));
      await Promise.resolve();
      assert.equal(protectedBox.querySelector('[data-commit]').disabled,invalid);
    }
    protectedBox.querySelector('[data-commit]').click();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(input.value,'E:/sample');
    assert.match(protectedBox.textContent,/保存失败/);
  } finally {dom.window.close();}
});
test('permission help follows deliberate navigation and hides after exit, while running keeps Stop', async()=>{
  const {dom,w,d,id}=fixture();
  try {
    const menu=id('permission-menu');
    menu.matches=(q:string)=>q===':popover-open';
    w.measureToolbar();await new Promise(resolve=>setImmediate(resolve));
    for(const el of menu.querySelectorAll('button'))el.getClientRects=()=>[{}];
    const radio=menu.querySelector('button');
    radio.focus();
    assert.equal(id('permission-help').hidden,true);
    radio.dispatchEvent(new w.KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}));
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(d.activeElement,menu.querySelectorAll('button')[1]);
    assert.equal(d.activeElement.getAttribute('aria-describedby'),'permission-help');
    assert.equal(id('permission-help').hidden,false);
    menu.dispatchEvent(new w.Event('toggle'));
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(id('permission-help').hidden,true);
    w.H.running=()=>true;w.H.composer.init();w.H.composer.sync();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(id('composer-tools').contains(id('btn-stop')),false);
    assert.equal(id('composer-tools').contains(id('btn-send')),true);
    assert.equal(id(id('thinking-menu').getAttribute('popovertarget')).contains(id('think-range')),true);
    assert.equal(id('composer-tools').contains(id('delivery')),true);
    assert.equal(d.querySelectorAll('#btn-stop').length,1);
  } finally {dom.window.close();}
});
test('bounded time calculations accept ISO timestamps and never expose raw arguments',()=>{
  const {dom,w}=fixture();
  try {
    const view=w.H.presentation.activity({blocks:[{kind:'tool',name:'检查',startedAt:'2026-01-01T00:00:00Z',endedAt:'2026-01-01T00:00:01Z',args:'hidden-argument'}]});
    assert.equal(view.steps[0].duration,1000);
    assert.equal(JSON.stringify(view).includes('hidden-argument'),false);
  } finally {dom.window.close();}
});
test('copying settings starts disabled without tokens, endpoints, credentials or previous job identity',()=>{
  const {dom,w}=fixture();
  try {
    const source={id:'source',name:'任务',enabled:true,apiKey:'key',headers:{token:'key'},baseUrl:'https://example.invalid/?secret=value',template:'custom',models:[{id:'a'}],conversationId:'private'};
    const copy:Record<string,any>=providerCopy(source);
    assert.equal(copy.enabled,false);
    assert.equal(copy.apiKey,'');
    assert.equal(copy.baseUrl,'');
    assert.equal(Object.keys(copy.headers).length,0);
    assert.ok(!copy.id&&!copy.conversationId);
    assert.equal(copy.models.length,1);
    assert.equal(source.enabled,true);
    assert.equal((cronCopy(source) as Record<string,any>).enabled,false);
    assert.ok(!(cronCopy(source) as Record<string,any>).id);
    assert.equal(cronCopy({...source,assistantWatch:true}),null);
  } finally {dom.window.close();}
});
test('isolated plugins receive current Coding IDs at click time, never assistant IDs',()=>{
  const {dom,w,id,asset}=fixture();
  try {
    const html=asset('index.html');
    assert.ok(html.includes('<link rel="stylesheet" href="/isolated-plugins.css">'));
    assert.ok(html.includes('<script src="/isolated-plugins.js" defer></script>'));
    const seen:any[]=[];
    w.addEventListener('trutina-library',(event:any)=>seen.push(event.detail));
    let current:any={id:'coding-a',origin:'user'};
    w.H.current=()=>current;
    w.H.assistant={active:()=>false,isAssistant:(conv:any)=>conv.origin.startsWith('bot:')};
    id('btn-artifact-library').click();
    current={id:'coding-b',origin:'user'};
    w.H.presentation.library('settings');
    current={id:'restricted',origin:'bot:demo'};
    id('btn-artifact-library').click();
    current=null;
    id('btn-artifact-library').click();
    assert.deepEqual(JSON.parse(JSON.stringify(seen)),[
      {mode:'library',conversationId:'coding-a'},{mode:'settings',conversationId:'coding-b'},
      {mode:'library',conversationId:null},{mode:'library',conversationId:null}]);
    assert.ok(readFileSync(join(root,'presentation/SettingsDialog.svelte'),'utf8').includes("H.presentation.library('settings')"));
  } finally {dom.window.close();}
});
test('non-chat views reclaim the review pane and restore it without overwriting preferences',async()=>{
  const {dom,w,id}=fixture();
  try{
    const before=w.localStorage.getItem('trutina.presentation.v1');
    id('chat-view').hidden=true;
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(id('app').style.getPropertyValue('--right-w'),'0px');
    assert.equal(id('panel').inert,true);
    assert.equal(w.H.layout.rightOpen(),false);
    id('chat-view').hidden=false;
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(id('app').style.getPropertyValue('--right-w'),'373px');
    assert.equal(id('panel').inert,false);
    assert.equal(w.localStorage.getItem('trutina.presentation.v1'),before);
  } finally {dom.window.close();}
});
test('a collapsed model control anchors to the visible More button',()=>{
  const {dom,w,id}=fixture();
  try {
    assert.equal(w.H.presentation.anchor(id('chip-model')),id('chip-model'));
    id('composer-tools').append(id('chip-model'));
    assert.equal(w.H.presentation.anchor(id('chip-model')),id('btn-composer-tools'));
  } finally {dom.window.close();}
});
test('drafting is local while bootstrap is unavailable, with one shared send gate for keyboard and button',()=>{
  const {dom,w,id,asset}=fixture();
  try {
    w.H.state={settings:null};
    id('input').value='正在写草稿…';
    assert.equal(w.H.presentation.ready(),false);
    assert.equal(id('input').disabled,false);
    assert.equal(id('input').value,'正在写草稿…');
    w.H.state.settings={};
    assert.equal(w.H.presentation.ready(),true);
    const composer=readFileSync(join(root,'presentation/Composer.svelte'),'utf8');
    assert.match(composer,/offline=H\.presentation\?\.ready\?\.\(\)===false/);
    assert.match(composer,/disabled=offline\|\|/);
    assert.match(composer,/function submit\(\)[\s\S]*?update\(\);\s+if\(disabled\)/);
  } finally {dom.window.close();}
});
test('narrow drawer and review overlay never leave the interactive surface inert',()=>{
  const {dom,w,id}=fixture();
  try{
    Object.defineProperty(id('app'),'clientWidth',{value:720});
    w.H.composer={dismissPopups(){}};
    w.H.layout.toggleRight(true);
    assert.equal(id('app').style.getPropertyValue('--right-w'),'648px');
    assert.equal(id('center').inert,true);
    w.H.layout.toggleLeft(true);
    assert.equal(id('sidebar').inert,false);
    assert.equal(id('panel').inert,true);
    w.H.layout.toggleLeft(false);
    assert.equal(id('panel').inert,false);
    assert.equal(id('sidebar').inert,true);
    w.H.layout.toggleRight(false);
    assert.equal(id('center').inert,false);
  } finally {dom.window.close();}
});
