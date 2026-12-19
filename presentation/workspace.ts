// Load a single typed conversation workspace for both color/layout variants. No alternate renderer.
import {mount} from 'svelte';
import MemoryPanel from './MemoryPanel.svelte';
import type {MemoryHost} from './session-receipts.ts';
import {installPlugins} from './plugin-main.ts';
import {installTurnViews} from './turn-main.ts';
import {installChat} from './chat-main.ts';
import {installLibraryPicker,type LibraryHost} from './library-picker.ts';
import {installComposer} from './composer-main.ts';
import {installSettings} from './settings-main.ts';
import {timeline,type StreamHost} from './stream-main.ts';
import './workspace.css';
import {formatCharges} from './currency.ts';
type Host=Parameters<typeof installChat>[0]&Parameters<typeof installComposer>[0]&Parameters<typeof installSettings>[0]&Parameters<typeof installPlugins>[0]&LibraryHost&MemoryHost&StreamHost;
const H=(window as Window&typeof globalThis&{H:Host}).H;
Object.assign(H,{formatCharges});
window.addEventListener('vernier:money',()=>{
  (H as unknown as {stats?:{render:()=>void}}).stats?.render();
  document.querySelectorAll('.turn-why[open]').forEach(el=>el.dispatchEvent(new Event('pricechange')));
});
installPlugins(H);
installChat(H);
installTurnViews(H);
installComposer(H);
// The deferred host defines current() and running() after the workspace has registered commands.
// Standalone settings surfaces do not mount a conversation or its attachment picker.
if(document.getElementById('chat-view')){
  if(typeof H.current==='function')installLibraryPicker(H);
  else document.addEventListener('DOMContentLoaded',()=>installLibraryPicker(H),{once:true});
}
installSettings(H);
H.sessionMemory=mount(MemoryPanel,{target:document.body,props:{H}});
const chat=document.getElementById('chat'),scroll=document.getElementById('chat-scroll');
if(chat&&scroll)Object.assign(H,{stream:timeline(H,chat,scroll)});
