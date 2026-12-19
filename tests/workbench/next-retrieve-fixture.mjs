// Run the actual Svelte components offline in a DOM with the workbench API replaced at the host boundary.
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';

const dir=fileURLToPath(new URL('../../presentation/',import.meta.url));
const modules=process.env.TRUTINA_UI_MODULES||join(dir,'node_modules');
const require=createRequire(join(modules,'../package.json'));
const {JSDOM}=require('jsdom');
export const {compile,parse}=require('svelte/compiler');
const {build}=require('esbuild');
const bundles=new Map();
/** Bundle only the requested entry and its real imports, with no writes or old scripts. */
export async function bundle(entry) {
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
export function browser(t,html='',hash=''){
  const dom=new JSDOM(html,{runScripts:'outside-only',url:'https://workbench.invalid/'+hash});
  const w=dom.window,d=w.document;
  t.after(async()=>{
    // The chat observer unmounts detached Svelte roots and releases document listeners asynchronously.
    d.body.replaceChildren();
    await new Promise(resolve=>setImmediate(resolve));
    w.close();
  });
  w.structuredClone=structuredClone;
  w.HTMLDialogElement.prototype.showModal=function(){this.open=true;};
  w.HTMLDialogElement.prototype.close=function(){this.open=false;this.dispatchEvent(new w.Event('close'));};
  w.ResizeObserver=class {observe(){} disconnect(){}};
  return {w,d};
}

/** Mount the production section or the whole dialog. Only persistence crosses the test boundary. */
export async function settingsView(t,component,props={},api={}){
  const {w,d}=browser(t,'<html data-presentation="v1"><body><button id="btn-settings">设置</button></body></html>');
  const calls=[],notes=[];
  const state={settings:props.settings??{theme:'system',features:{},subagents:{models:{},agents:{}}},currentId:'c',convs:new Map([['c',{id:'c',project:'sandbox',origin:'user'}]]),
    models:[{id:'catalog/a',label:'模型 A',providerId:'catalog'}],agents:[{name:'inspect',enabledByDefault:true,source:'built-in',description:'检查'},{name:'fixed',model:'unavailable',source:'project'}]};
  const save=async (patch,base)=>{
    calls.push({patch,base});
    state.settings={...state.settings,...patch,...(patch.features?{features:{...state.settings.features,...patch.features}}:{})};
    return state.settings;
  };
  const H=w.H={state,api:{settings:save,bootstrap:async()=>({settings:state.settings}),...api},toast:m=>notes.push(m),fmt:{num:String},
    confirm:async()=>false,applyAppearance:()=>{d.documentElement.dataset.theme=state.settings.theme;},composer:{sync(){},focus(){},isEmpty:()=>true},
    panels:{refresh(){}},refreshDeliverySettings:()=>H.settings?.syncDeliveryToggles()};
  w.properties={H,save,flash:m=>notes.push(m),dirty(){},version:0,settings:state.settings,...props};
  w.confirm=()=>false;
  w.eval(await bundle(component?
    "import {mount,flushSync} from 'svelte';import C from './"+component+".svelte';window.component=flushSync(()=>mount(C,{target:document.body,props:window.properties}));":
    "import {installSettings} from './settings-main.ts'; installSettings(window.H);window.H.settings.init();"));
  const tick=()=>new Promise(resolve=>setImmediate(resolve));
  const find=selector=>d.querySelector(selector);
  const button=(label,root=d)=>[...root.querySelectorAll('button')].find(b=>b.textContent.trim()===label);
  const fire=(el,type)=>el.dispatchEvent(new w.Event(type,{bubbles:true,cancelable:true}));
  const enter=(el,value,type='input')=>{el.value=value;fire(el,type);};
  await tick();
  return {d,w,H,calls,notes,tick,find,button,fire,enter,state};
}
