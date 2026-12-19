// Register only the workbench event at startup. All component initialization waits for an explicit open.
import './library-theme.css';
import type { Client } from './library-session.ts';
let generation=0;
let dispose:(()=>void)|undefined;

/** Invalidate in-flight imports and mounted conversations together. */
function closeLibrary(){
  generation++;
  const old=dispose;dispose=undefined;old?.();
}
window.addEventListener('harness:current-conversation',closeLibrary);
window.addEventListener('pagehide',closeLibrary);
window.addEventListener('trutina-library',async event=>{
  const detail=(event as CustomEvent).detail;
  if(!detail||!['settings','library'].includes(detail.mode)) return;
  closeLibrary();
  const token=generation;
  const conversationId=typeof detail.conversationId==='string'?detail.conversationId:'';
  // esbuild keeps both imports local in the IIFE, behind lazy initializers.
  const [{mount,unmount},{default:Library}]=await Promise.all([import('svelte'),import('./IsolatedPlugins.svelte')]);
  if(token!==generation) return;
  const api=(window as Window & {H?:{api?:Client}}).H?.api;
  const instance=mount(Library,{target:document.body,props:{
    api,conversationId,initialMode:detail.mode,close:()=>{if(token===generation) closeLibrary();}
  }});
  dispose=()=>{void unmount(instance);};
});
