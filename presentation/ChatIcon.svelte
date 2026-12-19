<!-- Reuse the shared glyph data while keeping SVG placement in the Svelte template. -->
<script lang="ts">
  import type { Host } from './chat-host.ts';
  let {H,name,cls=''}:{H:Host;name:string;cls?:string}=$props();
  let svg:SVGSVGElement;
  $effect(()=>{ svg.replaceChildren(...H.icon(name).childNodes); });
</script>
<svg bind:this={svg} class={'ic '+cls} viewBox="0 0 24 24" aria-hidden="true" focusable="false"></svg>
