<!-- Copy the current content, including deltas received after the button was mounted. -->
<script lang="ts">
  import { onDestroy } from 'svelte';
  import type {Host} from './chat-host.ts';
  import ChatIcon from './ChatIcon.svelte';
  let {H,getText,label='复制'}:{H:Host;getText:()=>string;label?:string}=$props();
  let copied=$state(false),timer:number|undefined;
  /** Avoid activating the surrounding row when copying its payload. */
  function copy(event:MouseEvent){
    event.stopPropagation();
    void H.copy(getText());
    copied=true;
    window.clearTimeout(timer);
    timer=window.setTimeout(()=>copied=false,1500);
  }
  onDestroy(()=>window.clearTimeout(timer));
</script>
<button type="button" class="icon-btn xs" title={label} aria-label={label} onclick={copy}><ChatIcon {H} name={copied?'check':'copy'}/></button>
