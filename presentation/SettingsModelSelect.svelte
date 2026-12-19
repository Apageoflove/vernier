<!-- Keep selected but unavailable identifiers visible until an explicit user choice. -->
<script lang="ts">
  import {tick} from 'svelte';
  import type {CatalogModel} from './settings-host.ts';
  let {models,value,label,empty='默认（跟随设置）',disabled=false,onchange}:{
    models:CatalogModel[];value?:string|null;label:string;empty?:string;disabled?:boolean;onchange:(id:string|null)=>unknown
  }=$props();
  const uid=$props.id();
  let groups=$derived.by(()=>{
    const list=new Map<string,CatalogModel[]>();
    for(const m of models){
      const name=(m.source==='custom'?'自定义 · ':'Magpie · ')+m.providerId;
      if(!list.has(name))list.set(name,[]);
      list.get(name)!.push(m);
    }
    return [...list];
  });
  /** Always reflect the accepted value, including a rollback or a one-shot selection. */
  async function choose(control:HTMLSelectElement){
    try{await onchange(control.value||null);}finally{await tick();control.value=value??'';}
  }
</script>
<div class="field"><label for={uid} class="field-label">{label}</label>
  <select class="input" id={uid} {disabled} value={value??''} onchange={e=>choose(e.currentTarget)}>
    <option value="">{empty}</option>
    {#each groups as [name,rows]}<optgroup label={name}>
      {#each rows as row}<option value={row.id}>{row.label}  ({row.id})</option>{/each}
    </optgroup>{/each}
    {#if value&&!models.some(m=>m.id===value)}<option {value}>{value}（不可用）</option>{/if}
  </select>
</div>
