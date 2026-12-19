<!-- A rewind attachment has a single atomic remove button as its root. -->
<script lang="ts">
  import type {Chip} from './composer-document.ts';
  import {chipTitle,sendsOriginal,type Caps} from './composer-media.ts';
  let {part,locked,capabilities,remove}:{part:Chip;locked:boolean;capabilities:Caps;remove:()=>void;preview:()=>void}=$props();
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

<button type="button" class="att-chip" contenteditable="false" data-att-id={part.id} data-text-offset={part.textOffset}
  aria-label={'移除 '+label(part)} title={description} disabled={locked} onclick={remove}>
  {#if part.url}<img src={part.url} alt="" draggable="false"/>{/if}<span>{label(part)}{part.status==='processing'?'（处理中）':''}</span>
</button>
