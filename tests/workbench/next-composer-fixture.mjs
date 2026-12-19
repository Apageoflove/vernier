// Build only current Svelte sources in memory. Chromium and its fresh profile must both be on E:.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync,mkdtempSync,realpathSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

const source=fileURLToPath(new URL('../../presentation/',import.meta.url));
const modules=process.env.TRUTINA_UI_MODULES||join(source,'node_modules');
const require=createRequire(join(modules,'entry.cjs'));
const {build}=require('esbuild'),{compile}=require('svelte/compiler');
const builds=new Map();
export const entry="import {installComposer} from './composer-main.ts'; window.installComposer=installComposer;";

/** Match production compiler settings and reject template warnings. No workbench bundle is written. */
export async function compileEntry(contents=entry){
  if(!builds.has(contents))builds.set(contents,build({
    stdin:{contents,resolveDir:source,loader:'ts'},write:false,bundle:true,platform:'browser',target:'es2022',
    format:'iife',conditions:['browser','production'],nodePaths:[modules],logLevel:'silent',
    plugins:[{name:'local-composer',setup(builder){
      builder.onLoad({filter:/\.svelte$/},({path})=>{
        const result=compile(readFileSync(path,'utf8'),{filename:path,generate:'client',runes:true,dev:false});
        assert.deepEqual(result.warnings.map(w=>w.message),[]);
        return {contents:result.js.code,loader:'js',resolveDir:dirname(path)};
      });
    }}]
  }).then(result=>result.outputFiles[0].text));
  return builds.get(contents);
}

/** Create a minimal host for command-level tests, never a second implementation of editing rules. */
export function host(w) {
  const d=w.document;
  const modelId='auto/deepseek-v4.1-flash';
  const state={currentId:null,settings:{defaultModelId:modelId},models:[{id:modelId,reasoning:true,vision:true}],
    draft:{},turns:[],convs:new Map(),commands:[]};
  const sent=[],warnings=[];
  const H=w.H={state,current:()=>state.convs.get(state.currentId)||null,project:()=>'',running:()=>false,
    icon:()=>d.createElement('i'),fmt:{base:path=>path.split(/[\\/]/).pop(),num:String},place(){},pushLayer(){return ()=>{};},
    toast:text=>warnings.push(text),base64Url:(data,mime)=>'data:'+mime+';base64,'+data,
    actions:{send:async(text,attachments)=>sent.push({text,attachments}),patchCurrent:async patch=>{Object.assign(state.draft,patch);H.composer.sync();}},
    api:{skillSettings:async()=>({selected:[]})}};
  w.installComposer(H);
  H.composer.init();
  return {H,sent,warnings};
}

const markup='<!doctype html><meta charset="utf-8"><main id="center"><div id="chat-view"><div id="chat"></div><div id="composer-wrap"></div></div></main>';
/** Run native keyboard, selector and popup tests in a browser with all network requests intercepted. */
export async function composerPage(t){
  const env=process.env;
  for(const path of [env.HARNESS_LOCAL_UI_CHROMIUM,env.HARNESS_PLAYWRIGHT_ROOT,env.HARNESS_TEST_TMP])assert.match(realpathSync(path),/^E:[\\/]/i);
  const {chromium}=await import(pathToFileURL(join(env.HARNESS_PLAYWRIGHT_ROOT,'playwright/node_modules/playwright/index.mjs')));
  const dir=mkdtempSync(join(env.HARNESS_TEST_TMP,'composer-browser-'));
  const context=await chromium.launchPersistentContext(join(dir,'profile'),{
    executablePath:env.HARNESS_LOCAL_UI_CHROMIUM,downloadsPath:join(dir,'downloads'),serviceWorkers:'block',timeout:8000,
    env:{...env,HOME:dir,USERPROFILE:dir,APPDATA:dir,LOCALAPPDATA:dir},
    args:['--disable-background-networking','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND','--disk-cache-dir='+join(dir,'cache')]
  });
  const page=context.pages()[0],errors=[];
  t.after(async()=>{await context.close();assert.deepEqual(errors,[]);});
  page.on('pageerror',error=>errors.push(error.message));
  page.setDefaultTimeout(3500);
  await context.route('**/*',route=>{
    if(route.request().url()==='http://composer.test/')return route.fulfill({contentType:'text/html',body:markup});
    errors.push('Blocked non-fixture request');return route.abort();
  });
  await page.goto('http://composer.test/');
  await page.addScriptTag({content:await compileEntry()});
  await page.evaluate(host,await page.evaluateHandle(()=>window));
  return page;
}

// The shared fixture honors HARNESS_ALIGNMENT_WORKBENCH when validating an isolated build.
export {workbench} from './alignment-ui-fixture.mjs';
