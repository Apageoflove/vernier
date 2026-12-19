// Playwright fixture for real Svelte message controls. No external services or legacy UI scripts.
import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {basename,join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {requirePlaywrightRoot} from './playwright-root.mjs';
import {localChromium} from '../../src/workbench/preview-chromium.ts';

const app=fileURLToPath(new URL('../../workbench/',import.meta.url));
const source=fileURLToPath(new URL('../../presentation/',import.meta.url));
const bundles=new Map();
const read=name=>readFileSync(join(app,name),'utf8');
const html=read('index.html').replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,'').replace(/<link\b[^>]*>/gi,'');

/** Prefer the integrated runtime. During migration build only actual product entries in memory. */
async function bundle(scope){
  if(existsSync(join(app,'workspace.js'))) return read('workspace.js');
  if(bundles.has(scope)) return bundles.get(scope);
  const modules=resolve(process.env.TRUTINA_UI_MODULES||join(source,'node_modules'));
  const require=createRequire(join(modules,'entry.cjs'));
  const {build}=require('esbuild'),{compile}=require('svelte/compiler');
  // Settings pushes acknowledged changes into the real composer, including in source-only runs.
  const entries=scope==='chat'?['Chat']:scope==='Settings'?['Chat','Composer','Settings']:['Chat',scope];
  const code=entries.map(name=>"import {install"+name+"} from './"+name.toLowerCase()+"-main.ts';install"+name+"(window.H);").join('\n');
  const result=await build({stdin:{contents:code,resolveDir:source},bundle:true,write:false,format:'iife',platform:'browser',
    target:'es2022',logLevel:'silent',nodePaths:[modules],conditions:['browser','production'],plugins:[{
      name:'svelte-message-client',setup(builder){
        builder.onLoad({filter:/\.svelte$/},({path})=>{
          const built=compile(readFileSync(path,'utf8'),{filename:basename(path),generate:'client',runes:true,dev:false});
          assert.deepEqual(built.warnings.map(w=>w.message),[]);
          return {contents:built.js.code,loader:'js'};
        });
      }
    }]});
  const js=result.outputFiles.find(output=>!output.path.endsWith('.css')).text;
  bundles.set(scope,js);
  return js;
}

/** Use a clean local browser and allow only explicit same-origin fixture API routes. */
export async function messagePage(t,{scope='chat',board,allow=()=>false,prepare,scripts=[]}={}){
  const js=await bundle(scope);
  const {chromium}=await import(pathToFileURL(join(requirePlaywrightRoot(),'playwright/node_modules/playwright/index.mjs')));
  const executablePath=localChromium();
  assert.ok(executablePath,'Local Chromium is required');
  const browser=await chromium.launch({executablePath,args:['--disable-background-networking','--no-first-run']});
  const errors=[];
  t.after(async()=>{await browser.close();assert.deepEqual(errors,[]);});
  const page=await browser.newPage({viewport:{width:1100,height:900},serviceWorkers:'block'});
  page.setDefaultTimeout(4000);
  page.on('pageerror',error=>errors.push(error.message));
  const origin=board?.origin??'http://127.0.0.1';
  assert.ok(['127.0.0.1','localhost','[::1]'].includes(new URL(origin).hostname));
  await page.route('**/*',route=>{
    const url=new URL(route.request().url());
    if(url.origin!==origin) return route.abort();
    if(url.pathname==='/') return route.fulfill({contentType:'text/html; charset=utf-8',body:html});
    if(board&&allow(url.pathname)) return route.continue();
    return route.fulfill({status:404,json:{error:'Unknown fixture route'}});
  });
  await page.goto(origin+'/'+(board?.hash??'#key=fixture'));
  for(const name of ['api.js','ui.js']) await page.addScriptTag({content:read(name)});
  if(prepare) await page.evaluate(prepare);
  await page.addScriptTag({content:js});
  for(const name of scripts) await page.addScriptTag({content:read(name)});
  return page;
}
