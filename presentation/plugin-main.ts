// Install exactly one marketplace per workbench and expose only its navigation commands.
import {flushSync,mount} from 'svelte';
import PluginMarket from './PluginMarket.svelte';
import type {PluginHost} from './plugin-catalog.ts';

const installed=new WeakSet<PluginHost>();
/** Some embedded shells lack a marketplace destination, so leave their navigation unchanged. */
export function installPlugins(H:PluginHost){
  const view=document.getElementById('plugins-view'),entry=document.getElementById('btn-plugins');
  if(!view||!entry||installed.has(H))return;
  const {show,hide}=flushSync(()=>mount(PluginMarket,{target:view,props:{H,view,entry}}));
  Object.assign(H,{plugins:{show,hide,isActive:()=>!view.hidden}});
  entry.addEventListener('click',()=>{if(view.hidden)void show();});
  installed.add(H);
}
