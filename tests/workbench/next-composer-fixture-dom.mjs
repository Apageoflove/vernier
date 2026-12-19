// Mount real Svelte editors in separate DOM realms. Only asynchronous decoder timing is controlled.
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {afterEach} from 'node:test';
import {compileEntry,host,entry} from './next-composer-fixture.mjs';

const modules=process.env.TRUTINA_UI_MODULES||fileURLToPath(new URL('../../presentation/node_modules/',import.meta.url));
const {JSDOM}=createRequire(join(modules,'entry.cjs'))('jsdom');
const script=await compileEntry(entry+
  "import {ComposerDocument} from './composer-document.ts';import {createEditor} from './composer-editor.ts';"+
  'Object.assign(window,{ComposerDocument,createEditor});');
const windows=new Set();
afterEach(()=>{for(const w of windows)w.close();windows.clear();});

/** Use DOM events that bubble to the mounted form and the global Svelte listener. */
export function workbench(store){
  const {window:w}=new JSDOM('<main id="center"><div id="chat-view"><div id="composer-wrap"></div></div></main>',
    {runScripts:'outside-only',url:'http://composer.test/'});
  windows.add(w);
  if(store)Object.defineProperty(w,'sessionStorage',{value:store});
  w.ResizeObserver=class {observe(){} disconnect(){}};
  w.HTMLElement.prototype.fire=function(type,fields={}){
    return this.dispatchEvent(Object.assign(new w.Event(type,{bubbles:true,cancelable:true}),fields));
  };
  w.harnessDesktop={getPathForFile:file=>file.path};
  w.eval(script);
  const {H,sent,warnings}=host(w),processing=[];
  let assistant=false;
  H.assistant={active:()=>assistant,lockedReason:()=>'',placeholder:()=>''};
  H.actions.send=async(text,attachments)=>{sent.push({text,attachments:structuredClone(attachments)});};
  H.attach.processImage=()=>new Promise((resolve,reject)=>processing.push({resolve,reject}));
  const setMode=mode=>{assistant=mode;H.composer.loadDraft(null);};
  const get=id=>w.document.getElementById(id);
  const drop=(...files)=>get('center').fire('drop',{dataTransfer:{files,types:['Files']}});
  const submit=()=>get('composer').fire('submit');
  const chips=()=>get('attachments').querySelectorAll('[data-att-id]');
  /** Give the independent rewind editor its own actual mount point. */
  function element(tag){
    const parent=w.document.createElement('div'),area=w.document.createElement(tag);
    parent.className='inline-edit';parent.append(area);w.document.body.append(parent);
    return area;
  }
  return {window:w,H,get,area:get('input'),sent,warnings,processing,setMode,drop,submit,chips,element};
}

/** Mount the exported controller for direct history and IME assertions. */
export function mountedEditor(text,at){
  const {H,window:w,element}=workbench(),area=element('textarea');
  area.value=text;area.setSelectionRange(at,at);
  const editor=w.createEditor(H,area,new w.ComposerDocument(text),true);
  return {area,editor,Document:w.ComposerDocument};
}
