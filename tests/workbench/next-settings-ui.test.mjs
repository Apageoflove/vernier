// Run the actual Svelte components offline in a DOM with the workbench API replaced at the host boundary.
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
/** Bundle only the requested entry and its real imports, with no writes or old scripts. */
async function bundle(entry) {
  if(bundles.has(entry))return bundles.get(entry);
  const result=await build({stdin:{contents:entry,resolveDir:dir},bundle:true,write:false,logLevel:'silent',
    platform:'browser',nodePaths:[modules],conditions:['browser'],plugins:[{name:'components',setup(builder){
      builder.onLoad({filter:/\.svelte$/},({path})=>({
        contents:compile(readFileSync(path,'utf8'),{filename:path,generate:'client'}).js.code,
        resolveDir:dirname(path),loader:'js'
      }));
    }}]});
  const js=result.outputFiles[0].text;
  bundles.set(entry,js);
  return js;
}
/** Supply browser primitives unavailable in JSDOM, without contacting APIs or the network. */
async function open(t,component,props={},api={}){
  const dom=new JSDOM('<html data-presentation="v1"><body><button id="btn-settings">设置</button></body></html>',{runScripts:'outside-only',url:'https://workbench.invalid/'});
  const w=dom.window,d=w.document;
  t.after(()=>w.close());
  w.structuredClone=structuredClone;
  w.HTMLDialogElement.prototype.showModal=function(){this.open=true;};
  w.HTMLDialogElement.prototype.close=function(){this.open=false;this.dispatchEvent(new w.Event('close'));};
  const calls=[],notes=[];
  const state={settings:{theme:'system',features:{},subagents:{models:{},agents:{}}},currentId:'c',convs:new Map([['c',{id:'c',project:'sandbox',origin:'user'}]]),
    models:[{id:'catalog/a',label:'模型 A',providerId:'catalog'}],agents:[{name:'inspect',enabledByDefault:true,source:'built-in',description:'检查'},{name:'fixed',model:'unavailable',source:'project'}]};
  const save=async (patch,base)=>{calls.push({patch,base});return state.settings={...state.settings,...patch};};
  const H=w.H={state,api:{settings:save,bootstrap:async()=>({settings:state.settings}),...api},toast:m=>notes.push(m),fmt:{num:String},
    confirm:async()=>false,applyAppearance:()=>{d.documentElement.dataset.theme=state.settings.theme;},composer:{sync(){},focus(){},isEmpty:()=>true},
    panels:{refresh(){}},presentation:{sessionAccess:()=>d.createElement('button')},refreshDeliverySettings:()=>H.settings?.syncDeliveryToggles()};
  w.properties={H,save,flash:m=>notes.push(m),dirty(){},version:0,settings:state.settings,...props};
  w.confirm=()=>false;
  w.eval(await bundle(component?
    "import {mount,flushSync} from 'svelte';import C from './"+component+".svelte';window.component=flushSync(()=>mount(C,{target:document.body,props:window.properties}));":
    "import {installSettings} from './settings-main.ts'; installSettings(window.H);installSettings(window.H);window.H.settings.init();window.H.settings.init();"));
  const tick=()=>new Promise(resolve=>setTimeout(resolve,8));
  const find=selector=>d.querySelector(selector);
  const button=(label,root=d)=>[...root.querySelectorAll('button')].find(b=>b.textContent.trim()===label);
  const fire=(el,type)=>el.dispatchEvent(new w.Event(type,{bubbles:true,cancelable:true}));
  const enter=(el,value,type='input')=>{el.value=value;fire(el,type);};
  await tick();
  return {d,w,H,calls,notes,tick,find,button,fire,enter,state};
}

test('resource changes retain the expected revision, keep conflicts editable and never replay an accepted mutation',async t=>{
  let failed=false,updates=0,blocked=true;
  const {find,enter,fire,tick,w}=await open(t,'SettingsResource',{kind:'general',title:'预设',hint:'测试'},{
    settingsResource:async(action,body)=>{
      if(action==='list'){if(failed)throw Error('read');return {items:[{id:'a',name:'原值',revision:7,data:{theme:'light'}}]};}
      assert.equal(action,'update');assert.equal(body.expectedRevision,7);assert.equal(body.name,'本地');
      updates++;if(blocked)throw Object.assign(Error('conflict'),{status:409});
      failed=true;return {item:{id:'a'}};
    }
  });
  w.confirm=()=>true;
  enter(find('[name=resource]'),'a','change');await tick();
  enter(find('[name=name]'),'本地');await tick();
  const form=find('form.resource-editor');fire(form,'submit');await tick();
  assert.equal(form.dataset.dirty,'true');assert.equal(find('[name=name]').value,'本地');assert.match(form.textContent,/冲突/);
  blocked=false;fire(form,'submit');await tick();fire(form,'submit');await tick();
  assert.equal(updates,2);assert.match(form.textContent,/回读失败/);
});

test('general restores failed switches, reports conflicts and sends only one flag',async t=>{
  let conflict=true;const seen=[];
  const {find,fire,tick,button,d}=await open(t,'SettingsGeneral',{save:async patch=>{
    seen.push(patch);if(conflict)throw Object.assign(Error('conflict'),{status:409});
    return {features:{planGate:true}};
  }});
  const control=find('[data-feature-toggle=planGate]');control.focus();control.click();await tick();
  assert.equal(control.checked,false);assert.equal(d.activeElement,control);assert.match(d.body.textContent,/未覆盖/);
  assert.ok(button('重新读取'));conflict=false;control.click();await tick();
  assert.equal(JSON.stringify(seen.at(-1)),JSON.stringify({features:{planGate:true}}));
  const threshold=find('input[max="95"]');threshold.value='40';fire(threshold,'change');await tick();
  assert.equal(seen.length,2);
  button('深色').click();await tick();assert.equal(seen.at(-1).theme,'dark');
});

test('selector groups the live catalog and retains an unavailable model without silently changing it',async t=>{
  const chosen=[];
  const {find,enter}=await open(t,'SettingsModelSelect',{models:[{id:'draft',providerId:'demo',source:'custom',label:'本地'}],value:'retired',label:'选择模型',onchange:v=>chosen.push(v)});
  assert.equal(find('select').value,'retired');
  assert.match(find('optgroup').label,/自定义/);enter(find('select'),'draft','change');
  assert.deepEqual(chosen,['draft']);
});

test('permission collections recheck the host, protect fixed roots and preserve a competing local draft',async t=>{
  const {find,button,enter,tick,calls,state,d}=await open(t,'SettingsBasics',{section:'permissions'});
  button('添加命令前缀').click();await tick();enter(find('.resource-item input'),'npm test');await tick();
  state.settings={commandAllowlist:['changed']};
  find('[data-commit]').click();await tick();
  assert.equal(calls.length,0);assert.match(d.body.textContent,/其他窗口/);
  assert.equal(find('.resource-item input').value,'npm test');
  assert.equal(d.querySelectorAll('.perm-card').length,4);
});
test('agent model source precedence, failed save rollback and catalog state are preserved',async t=>{
  let fail=false;const patches=[];
  const {find,tick,enter}=await open(t,'SettingsBasics',{section:'agents',save:async p=>{
    if(fail)throw Error('拒绝');patches.push(p);return p;
  }});
  assert.equal(find('[data-model-source="role"] select'),null);
  assert.match(find('[data-model-source="role"]').textContent,/不会自动/);
  const model=find('[data-model-source="inherit"] select');enter(model,'catalog/a','change');await tick();
  assert.equal(patches[0].subagents.models.inspect,'catalog/a');
  fail=true;enter(model,'','change');await tick();
  assert.equal(find('[data-model-source="settings"] select').value,'catalog/a');
});
test('storage cleanup needs positive confirmation and includes the displayed archive timestamp',async t=>{
  const received=[];const data={runtime:'demo',bytes:{sqlite:1234},archived:[{id:'a',title:'记录',updatedAt:'rev',expired:true}]};
  const {button,H,tick}=await open(t,'SettingsBasics',{section:'storage'},{storage:async patch=>{if(patch)received.push(patch);return data;}});
  button('清理检查点').click();await tick();assert.equal(received.length,0);
  H.confirm=async()=>true;button('清理检查点').click();await tick();
  assert.equal(received[0].updatedAt,'rev');assert.equal(received[0].id,'a');
});

test('policy and writer grants are separate; mode and grant never target a replacement conversation',async t=>{
  const policy={mode:'locked',modelAllowlist:['catalog/a'],tierModels:{T1:'inherit',T2:'catalog/a',T3:'inherit'},maxParallel:4,sessionTokenLimit:12345,childDurationMs:45000,costCeilingUSD:null};
  const changes=[],grants=[],modes=[];
  const {find,button,enter,fire,tick,state,d}=await open(t,'SettingsSupervisor',{},{
    supervisorPolicy:async body=>{if(body)changes.push(body);return {revision:body?1:0,policy:body?.policy||policy};},
    supervisorMode:async(id,body)=>{if(body)modes.push(id);return {enabled:!!body?.enabled};},
    supervisorWriterGrant:async(id,body)=>{if(body)grants.push(id);return {revision:3,paths:['src/a.ts']};}
  });
  assert.match(d.body.textContent,/默认值，尚未保存.*锁定.*12345.*45 秒/s);
  enter(find('form select'),'auto','change');await tick();assert.match(d.body.textContent,/尚未保存 · 锁定/);
  fire(find('form'),'submit');await tick();assert.equal(changes[0].expectedRevision,0);assert.equal(changes[0].policy.mode,'auto');
  assert.match(d.body.textContent,/已保存 · 自动/);
  state.currentId='other';button('切到总管模式').click();button('保存写入授权').click();await tick();
  assert.deepEqual(modes,[]);assert.deepEqual(grants,[]);assert.match(d.body.textContent,/重新打开/);
});
test('a policy conflict blocks stale resubmission and keeps the editable text',async t=>{
  let writes=0;
  const policy={mode:'locked',modelAllowlist:['catalog/a'],tierModels:{T1:'inherit'},maxParallel:3,sessionTokenLimit:300,childDurationMs:7000,costCeilingUSD:null};
  const {find,enter,fire,tick,button}=await open(t,'SettingsSupervisor',{},{
    supervisorPolicy:async body=>{if(body){writes++;throw Object.assign(Error('冲突'),{status:409});}return {revision:11,policy};},
    supervisorMode:async()=>({enabled:true}),supervisorWriterGrant:async()=>({revision:2,paths:[]})
  });
  enter(find('form textarea'),'catalog/b');fire(find('form'),'submit');await tick();
  assert.equal(button('保存监督策略').disabled,true);assert.equal(find('form textarea').value,'catalog/b');
  fire(find('form'),'submit');await tick();assert.equal(writes,1);
});

test('provider editor guards billable actions and keeps reasoning, metadata and search selections on save',async t=>{
  const submitted=[],activity=[],drafts=[];
  const {button,find,tick,enter,fire,w,d}=await open(t,'SettingsProvider',{templates:[{id:'sample',name:'接口',api:'openai-completions',baseUrl:'https://host.invalid/v1'}],
    cancel(){},done:rows=>submitted.push(rows)},{
    normalizeProvider:async(url)=>({base:url,chatUrl:url+'/chat',modelsUrl:url+'/models',notes:[],flavor:'openai',hasVersion:true}),
    providerModels:async(draft,fetch)=>{drafts.push(fetch);return {models:draft.models,fetched:draft.models.length};},
    diagnoseProvider:async()=>{activity.push('billable');return {ok:true,summary:'ok',stages:[]};},
    saveProvider:async p=>{activity.push(p);return {providers:[p]};}
  });
  button('接口').click();await tick();assert.match(find('.url-preview').textContent,/POST https:\/\/host.invalid/);
  const input=find('.manual-add input');enter(input,'foo');
  input.dispatchEvent(new w.KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true}));await tick();assert.equal(drafts.length,0);
  button('添加').click();await tick();assert.deepEqual(drafts,[false]);
  find('[aria-label="推理 foo"]').click();await tick();
  enter(find('.model-row details input'),'high, high, low');
  enter(find('.model-row details select'),'omit','change');
  const auto=find('.model-row select[aria-label="Auto 路由 foo"]');
  assert.equal(auto.value,'');
  enter(auto,'plan','change');
  enter(find('.num-contextWindow'),'300','change');
  enter(find('.model-search'),'absent');await tick();button('全不选').click();await tick();
  button('完整诊断（会产生少量计费）').click();await tick();assert.equal(activity.length,0);
  enter(find('.model-search'),'foo');await tick();
  assert.ok(find('.model-row.selected'));assert.match(d.body.textContent,/已选 1/);
  button('保存').click();await tick();
  assert.equal(submitted.length,1);assert.equal(activity[0].models[0].sources.contextWindow,'user');
  assert.equal(activity[0].models[0].autoBilling,'plan');
  assert.equal(activity[0].models[0].reasoningOffMode,'omit');assert.equal(activity[0].models[0].reasoningSubset.join(','),'high,low');
});
test('copying a provider does not reuse the endpoint, masked credential, headers or identity',async t=>{
  const source={id:'stored',name:'本地',template:'custom',baseUrl:'https://old.invalid',apiKey:'masked',headers:{Example:'ignored'},enabled:true,models:[{id:'a'}]};
  const {find,button,tick}=await open(t,'SettingsModels',{},{
    providers:async()=>({providers:[source],templates:[]}),proxy:async()=>({setting:{mode:'system',url:'',magpie:false},system:{source:'none'}})
  });
  assert.ok(find('[data-anchor="proxy"]'));button('复制配置').click();await tick();
  assert.equal(find('.provider-base').value,'');assert.equal(find('.provider-key').value,'');assert.equal(find('.header-row'),null);
  assert.equal(find('.provider-form .switch').checked,false);assert.equal(find('.model-id').textContent,'a');
});

test('installed modal is unique, keeps a staged collection across search and SSE and routes focused tabs',async t=>{
  const {d,w,find,tick,button,H,enter,fire,calls}=await open(t);
  assert.equal(H._settings,undefined);
  assert.deepEqual(Object.keys(H.settings).sort(),['close','init','isOpen','onEvent','open','syncDeliveryToggles']);
  find('#btn-settings').click();await tick();
  assert.equal(d.querySelectorAll('dialog.settings[open]').length,1);
  assert.equal(find('.set-nav-item.active').textContent,'通用');
  button('深色').click();await tick();assert.equal(d.documentElement.dataset.theme,'dark');assert.equal(calls[0].base.theme,'system');
  enter(find('.set-search'),'权限');await tick();
  button('添加命令前缀').click();await tick();
  enter(find('.resource-item input'),'keep draft');await tick();
  H.settings.onEvent({type:'settings'});enter(find('.set-search'),'通用');await tick();
  assert.equal(find('.resource-item input').value,'keep draft');
  fire(find('dialog.settings'),'cancel');assert.ok(H.settings.isOpen());
  w.confirm=()=>true;H.settings.close();await tick();assert.ok(!H.settings.isOpen());
  H.api.providers=async()=>({providers:[],templates:[]});H.api.proxy=async()=>({setting:{mode:'system',url:''},system:{source:'none'}});
  H.settings.open('models','providers');await tick();
  assert.ok(find('[data-anchor="providers"]'));assert.equal(find('.set-search').value,'');
  H.settings.open('about');await tick();assert.match(find('.set-content').textContent,/Trutina Harness/);
  H.settings.close();assert.equal(H.settings.isOpen(),false);
});
