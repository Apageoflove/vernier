<!-- One static root keeps Svelte's conditional markers inside the non-editable chip. -->
<script lang="ts">
  import type {Chip} from './composer-document.ts';
  import {chipTitle,formatDuration,sendsOriginal,type Caps} from './composer-media.ts';
  let {part,locked,capabilities,remove,preview}:{part:Chip;locked:boolean;capabilities:Caps;remove:()=>void;preview:()=>void}=$props();
  const unsupported=$derived(part.kind!=='file'&&!capabilities.vision&&!sendsOriginal(part,capabilities));
  const description=$derived(title(part,capabilities)+(unsupported?'（当前模型不会收到）':''));
  /** Read a clean file label when there is no user-facing media name. */
  function label(item:Chip) {return item.name||item.path?.split(/[\\/]/).pop()||'附件';}
  /** Include the send format in the accessible name and tooltip. */
  function title(item:Chip,caps?:Caps) {
    return [item.token,chipTitle(item,caps),
      item.status==='processing'?'处理中':''].filter(Boolean).join(' · ');
  }
</script>

<span class:att-chip={part.kind==='file'} class:att-file={part.kind==='file'}
  class:att-media={part.kind!=='file'} class:att-video={part.kind==='video'}
  class:att-blocked={unsupported} class:att-processing={part.status==='processing'}
  role="group" title={description} aria-label={description} contenteditable="false" data-att-id={part.id} data-text-offset={part.textOffset}
  aria-keyshortcuts="Enter Delete Backspace">
  {#if part.kind!=='file'}
    <button type="button" class="chip-x att-x" tabindex="-1" aria-label={'移除 '+label(part)}
      title="移除" disabled={locked} onclick={remove}>×</button>
  {/if}
  <button type="button" class="composer-preview" aria-label={description}
    onclick={preview}>
    {#if part.kind==='file'}<span>{label(part)}</span>
    {:else if part.url}<img class="att-thumb" src={part.url} alt="" draggable="false"/>
    {:else}<span class="att-thumb att-thumb-icon">{part.kind==='video'?'▶':'…'}</span>{/if}
    {#if part.status==='processing'}<span class="att-spin" aria-hidden="true"></span>{/if}
    {#if part.kind==='video'}<span class="att-play" aria-hidden="true">▶</span><span class="att-duration">{sendsOriginal(part,capabilities)?'将发送原视频':formatDuration(part.durationSec||0)}</span>{/if}
    {#if part.token}<span class="att-duration">{part.token}</span>{/if}
    {#if unsupported}<span class="att-warn" aria-hidden="true">!</span>{/if}
  </button>
  {#if part.kind==='file'}
    <button type="button" class="chip-x att-x" tabindex="-1" aria-label={'移除 '+label(part)}
      title="移除" disabled={locked} onclick={remove}>×</button>
  {/if}
</span>
