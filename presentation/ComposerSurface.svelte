<!-- Keep browser-owned text ranges and Svelte-owned atomic chip controls in one editing host. -->
<script lang="ts">
  import {mount,unmount,onDestroy} from 'svelte';
  import ComposerChip from './ComposerChip.svelte';
  import ComposerInlineChip from './ComposerInlineChip.svelte';
  import type {Chip} from './composer-document.ts';
  import type {Caps} from './composer-media.ts';
  let {inline,remove,preview}:{inline:boolean;remove:(chip:Chip)=>void;preview:(chip:Chip)=>void}=$props();
  let element:HTMLDivElement;
  let active=$state(false),locked=$state(false),empty=$state(true);
  let capabilities=$state.raw<Caps>()!;
  const chips=new Map<Chip,ReturnType<typeof mountChip>>();
  let fragments:HTMLSpanElement[]=[];

  /** Keep the compiler's insertion point out of the completed Selection coordinate space. */
  function mountChip(source:Chip){
    let part=$state.raw({...source});
    const anchor=document.createTextNode('');
    element.append(anchor);
    const instance=mount(inline?ComposerInlineChip:ComposerChip,{target:element,anchor,props:{
      get part(){return part;},get locked(){return locked;},get capabilities(){return capabilities;},
      remove:()=>remove(source),preview:()=>preview(source)
    }});
    const node=anchor.previousElementSibling!;
    anchor.remove();
    return {node,refresh(){part={...source};},dispose(){void unmount(instance);}};
  }
  /** Selection offsets count only real text runs and atomic chips, including after a native IME commit. */
  export function render(value:(string|Chip)[],rich:boolean,disabled:boolean,caps:Caps,rebuild=false) {
    active=rich;locked=disabled;capabilities=caps;empty=!value.length;
    for(const [source,view] of chips)if(!value.includes(source)){view.dispose();chips.delete(source);}
    const texts:HTMLSpanElement[]=[];
    const nodes=value.map(part=>{
      if(typeof part==='string'){
        const span=(!rebuild&&fragments[texts.length])||document.createElement('span');
        span.className='ordered-fragment';span.setAttribute('role','presentation');
        if(span.textContent!==part)span.textContent=part;
        texts.push(span);
        return span;
      }
      const current=chips.get(part);
      if(current){current.refresh();return current.node;}
      const view=mountChip(part);chips.set(part,view);return view.node;
    });
    fragments=texts;
    // Move only out-of-order nodes. Replacing the entire surface would reset a live native range.
    let cursor=element.firstChild;
    for(const node of nodes){
      if(cursor===node)cursor=cursor.nextSibling;
      else element.insertBefore(node,cursor);
    }
    while(cursor){const next=cursor.nextSibling;cursor.remove();cursor=next;}
  }
  onDestroy(()=>{for(const view of chips.values())view.dispose();chips.clear();});
  /** Return the single editable host to the selection controller. */
  export function node(){return element;}
</script>

<div bind:this={element} id={inline?undefined:'attachments'} class="attachments"
  class:ordered-attachments={active||inline} class:inline-composer={active}
  role={active?'textbox':'list'} aria-label={active?(inline?'编辑图文消息':'图文消息输入'):'附件'}
  aria-multiline={active||undefined} aria-disabled={active?locked:undefined}
  {...{'aria-description':active?'用 Shift 和方向键选中图片，按回车预览，按删除键移除。':undefined}}
  contenteditable={active?(locked?'false':'true'):undefined} spellcheck="false" hidden={empty}></div>
