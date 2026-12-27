// Install one settings controller per workbench host without a second subscription or global section registry.
import {flushSync,mount} from 'svelte';
import SettingsDialog from './SettingsDialog.svelte';
import type {Controller,SettingsHost} from './settings-host.ts';
import type {ExtraHost} from './settings-extra.ts';

const installed=new WeakMap<SettingsHost,Controller>();
/** Attach only the public actions consumed by the boot sequence, shortcuts and SSE handler. */
export function installSettings(H:SettingsHost & Omit<ExtraHost,'settings'>){
  const previous=installed.get(H);
  if(previous)return previous;
  let bound=false;
  const controller:Controller={
    init(){
      if(bound)return;
      const launch=document.getElementById('btn-settings');
      if(!launch)throw Error('缺少设置入口');
      document.getElementById('btn-font')?.addEventListener('click',()=>view.open('general','font'));
      launch.addEventListener('click',()=>view.open());bound=true;
    },
    open:(name,focus)=>view.open(name,focus),
    close:()=>view.close(),
    isOpen:()=>view.isOpen(),
    onEvent:event=>view.onEvent(event),
    syncDeliveryToggles:()=>view.syncDeliveryToggles()
  };
  const host=Object.assign(H,{settings:controller});
  const view=flushSync(()=>mount(SettingsDialog,{target:document.body,props:{H:host}}));
  installed.set(H,controller);
  return controller;
}
