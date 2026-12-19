<!-- Stage permission collections locally until a validated server response replaces the draft. -->
<script lang="ts">
  type Settings=Record<string,string[]>;
  let {field,initial,save,floor=[]}:{field:string;initial:string[];save:(patch:Settings,base:string[])=>Promise<Settings|null>;floor?:string[]}=$props();
  let base=$derived([...initial]);
  let rows=$derived([...initial]);
  let busy=$state(false), feedback=$state('');
  let roots=$derived(field==='protectedRoots');
  let label=$derived(roots?'保护目录':'命令前缀');
  let clean=$derived(rows.map(row=>row.trim()));
  let dirty=$derived(JSON.stringify(clean)!==JSON.stringify(base));
  /** Normalize Windows separators and case for comparison only, never for the submitted spelling. */
  function key(value:string) {
    return roots&&/^(?:[a-z]:|\\\\)/i.test(value)?value.replaceAll('\\','/').replace(/\/+$/,'').toLowerCase():value;
  }
  /** Match the host limits without treating client validation as authorization. */
  function check(value:string,index:number) {
    if (!value) return '请填写'+label;
    if (value.length>(roots?1000:200)) return '内容过长';
    if (roots&&!/^(?:[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+|\/)/i.test(value)) return '需要绝对路径';
    if (floor.some(row=>key(row)===key(value))) return '系统已保护这个目录';
    if (clean.findIndex(row=>key(row)===key(value))!==index) return '已存在相同条目';
    return '';
  }
  let errors=$derived(clean.map(check));
  /** Keep the exact draft on errors. Newer settings can never silently overwrite a local edit. */
  async function commit(){
    if (busy||!dirty||errors.some(Boolean)) return;
    busy=true;
    feedback='';
    try {
      const result=await save({[field]:[...clean]},[...base]);
      if (!Array.isArray(result?.[field])) {feedback='保存失败，已保留草稿';return;}
      base=result![field].filter(value=>!floor.includes(value));
      rows=[...base];
      feedback='已保存，后续新工具调用生效';
    } catch (error) {feedback=error instanceof Error?error.message:'保存失败，已保留草稿';}
    finally {busy=false;}
  }
</script>
<div class="resource-editor" data-dirty={dirty} aria-busy={busy}>
  {#each rows as value,index}
    <div class="resource-item">
      <input class="input mono" aria-label={label+' '+(index+1)} aria-invalid={!!errors[index]} value={value}
        disabled={busy} oninput={event=>{rows=rows.map((entry,i)=>i===index?event.currentTarget.value:entry);feedback='';}} />
      <button class="btn sm" type="button" disabled={busy} data-remove onclick={()=>{rows=rows.filter((_,i)=>i!==index);feedback='';}}>移除</button>
      {#if errors[index]}<span class="field-error">{errors[index]}</span>{/if}
    </div>
  {:else}
    <p class="field-hint">{roots?'当前只保护系统固定目录':'没有自定义命令前缀'}</p>
  {/each}
  <div class="row">
    <button class="btn" type="button" data-add disabled={busy||rows.length>=(roots?100:500)}
      onclick={()=>{rows=[...rows,''];feedback='';}}>添加{label}</button>
    <button class="btn" type="button" data-reset disabled={busy||!dirty} onclick={()=>{rows=[...base];feedback='';}}>撤回修改</button>
    <button class="btn primary" type="button" data-commit disabled={busy||!dirty||errors.some(Boolean)} onclick={commit}>{busy?'保存中':'保存修改'}</button>
  </div>
  <p class="field-hint" role="status">{feedback||(dirty?'待保存，新增 '+clean.filter(row=>!base.includes(row)).length+' 条，移除 '+base.filter(row=>!clean.includes(row)).length+' 条':'')}</p>
</div>
