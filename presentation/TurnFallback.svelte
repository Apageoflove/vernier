<!-- Present the fallback selector only in the host's unlocked continuation branch. -->
<script lang="ts">
  let {ids,current,preferred}:{ids:string[];current?:string|null;preferred?:string|null}=$props();
  let choices=$derived(ids.filter(id=>id!==current));
  let select:HTMLSelectElement;
  /** Read the final native value, including changes from the host's select enhancement. */
  export function selected(){return select.value;}
</script>

<select aria-label="备用模型" bind:this={select}>
  {#each choices as id}<option value={id} selected={id===preferred}>{id}</option>{/each}
</select>
