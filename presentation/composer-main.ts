// Install the Svelte workbench composer at the original command registration point.
import {flushSync,mount} from 'svelte';
import Composer from './Composer.svelte';
import type {Payload} from './composer-document.ts';
import {bindInlineEdit} from './composer-editor.ts';
import * as media from './composer-media.ts';
import type {Host} from './composer-host.ts';

/** Register actions before bootstrap. The Svelte tree owns the entire composer root. */
export function installComposer(H:Host) {
  /** Mount synchronously for scripts loaded before app initialization. */
  function mountRoot(){
    const target=document.getElementById('composer-wrap');
    if(!target)return;
    target.replaceChildren();
    return flushSync(()=>mount(Composer,{target,props:{H}}));
  }
  let instance=mountRoot(),started=false;
  /** Early installation without a DOM defers mounting until the first host command. */
  function ready(){
    const component=instance??=mountRoot();
    if(component&&!started){
      started=true;
      component.init();flushSync();
    }
    return component;
  }
  const commands={
    init(){ready();},
    sync(){ready()?.sync();flushSync();},
    loadDraft(id:string|null){ready()?.loadDraft(id);flushSync();},
    annotate(text:string,file?:File){const result=ready()?.annotate(text,file);flushSync();return result;},
    setText(text:string){ready()?.setText(text);flushSync();},
    focus(){ready()?.commands().focus();},
    isEmpty(){return ready()?.commands().isEmpty()??true;},
    ownsImeKey(event:KeyboardEvent){return ready()?.commands().ownsImeKey(event)??false;},
    openModelPicker(options?:{visionHint?:boolean}){return ready()?.commands().openModelPicker(options);},
    pickProject(){return ready()?.pickProject();},
    dismissPopups(){instance?.dismissPopups();},
    bindInlineEdit(area:HTMLTextAreaElement,items?:Payload[]){return bindInlineEdit(H,area,items);},
    scopeInfo:media.scopeInfo
  };
  // Only the media service and live editor commands cross the host boundary.
  const {processImage,processVideo,formatDuration,pasteFiles,imeBlocks}=media;
  Object.assign(H,{composer:commands,attach:{processImage,processVideo,formatDuration,pasteFiles,imeBlocks}});
  return commands;
}
