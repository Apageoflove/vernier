<script lang="ts">
 import {moneyPrefs,setMoney} from './currency.ts';
 let {refresh=()=>{}}:{refresh?:()=>void}=$props();
 let prefs=$state(moneyPrefs()),error=$state('');
 function apply(){
  try{setMoney($state.snapshot(prefs));error='';refresh()}
  catch{error='汇率须大于 0 且不超过 10,000，或检查本地存储权限。'}
 }
</script>
<div class="money-options">
 <div><strong>显示币种</strong><p class="field-hint">仅换算界面金额，≈ 表示换算或估算。汇率手动设置，CSV 保留原币。</p></div>
 <div class="money-controls">
  <div class="v-segment" role="group" aria-label="显示币种">
   {#each ['CNY','USD'] as unit}
    <button type="button" aria-pressed={prefs.unit===unit} onclick={()=>{prefs.unit=unit==='USD'?'USD':'CNY';apply()}}>{unit==='CNY'?'￥ 人民币':'$ 美元'}</button>
   {/each}
  </div>
  <label>1 USD = <input class="input" aria-label="美元兑人民币汇率" type="number" min=".0001" max="10000" step="any" bind:value={prefs.rate} onchange={apply}/> CNY</label>
 </div>
 {#if error}<span role="alert">{error}</span>{/if}
</div>
