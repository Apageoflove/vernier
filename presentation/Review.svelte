<!-- Review takes over the pane without remounting the chat or losing its draft. -->
<script lang="ts">
  let { toggle }: { toggle:(value:boolean)=>void } = $props();
  let active = $state(false);
  /** Keep Escape and pointer activation on the same state transition. */
  export function focusReview(value:boolean) {
    active = value;
    toggle(value);
  }
</script>
<button id="review-focus" class="icon-btn" type="button" aria-pressed={active}
  title={active ? '返回对话 (Esc)' : '展开审查'} aria-label={active ? '返回对话' : '展开审查'}
  onclick={()=>focusReview(!active)}>
  <svg class="ic" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round">
    <path d={active ? 'M9 3v6H3m18 0h-6V3M9 21v-6H3m18 0h-6v6' : 'M3 9V3h6m6 0h6v6M3 15v6h6m6 0h6v-6'}/>
  </svg>
</button>
