<!-- Display verified file coverage. The host independently enforces conflicts and revision checks. -->
<script lang="ts">
  import {patchPreview,countPatch} from './chat-model.ts';
  import type {RewindInfo,RewindChoice} from './turn-types.ts';
  let {preview,choice}:{preview:RewindInfo;choice?:RewindChoice}=$props();
  let revert=$state<HTMLInputElement>();
  /** A plain undo or a conversation-only action never opts into file rollback implicitly. */
  export function revertFiles(){return revert?.checked===true;}
</script>

<div class="modal-body rewind-sheet">
  {#if choice}<p>操作涉及当前轮及后续 {choice.following} 轮。</p>
  {:else}<p>保留对话，撤销从此处起 {preview.turnIds?.length??1} 轮中已记录的文件改动。确认后才会修改文件。</p>{/if}
  {#if choice?.hasFiles}
    <label class="rewind-check"><input type="checkbox" checked bind:this={revert}/> 同时撤销这些轮次的文件改动</label>
  {/if}
  <details open>
  <summary class="rewind-count">已记录 {preview.files.length} 项文件快照</summary>
  <div class="rewind-files">
    {#each preview.files as file}
      {@const edits=file.edits??[]}
      {@const tally=edits.reduce((v,c)=>{const n=countPatch(c);return {add:v.add+n.add,del:v.del+n.del};},{add:0,del:0})}
      <details>
        <summary title={file.path}>
          <span class="rewind-name">{file.path.split(/[\\/]/).pop()}</span>
          {#if tally.add||tally.del}<span class="line-add">+{tally.add}</span><span class="line-del">−{tally.del}</span>{/if}
          <span class="rewind-effect" class:line-del={file.before===null}>{file.before===null?'将删除':file.after===null?'将恢复':'将还原'}</span>
          <span>查看差异</span>
        </summary>
        <ul class="rewind-path"><li>{file.via==='shell'?'命令':'文件工具'} · {file.path}</li></ul>
        {#each edits as edit}
          {@const diff=patchPreview(edit,{max:400})}
          {#if diff.rows.length}
            <pre>{#each diff.rows as row}<span class:line-add={row.cls==='add'} class:line-del={row.cls==='del'}>{row.sig}{row.text}{'\n'}</span>{/each}</pre>
          {/if}
          {#if diff.unavailable||diff.truncated||diff.hidden||!diff.rows.length}<p>{diff.hidden?'还有 '+diff.hidden+' 行未展示':diff.message}</p>{/if}
        {:else}<p>此快照没有可显示的差异记录。</p>{/each}
      </details>
    {/each}
  </div>
  </details>
  {#if preview.omissions.length}
    <details open>
      <summary>缺失的快照</summary>
      <ul>{#each preview.omissions as item}<li>{item.path?item.path+' · ':''}{item.reason}</li>{/each}</ul>
    </details>
  {/if}
  {#if preview.conflicts.length}
    <details open>
      <summary>以下冲突会阻止整次文件还原</summary>
      <ul>{#each preview.conflicts as conflict}<li>{conflict}</li>{/each}</ul>
    </details>
  {/if}
  {#if preview.pending}<p role="status">检查点 {preview.pending.checkpoint} 正在等待恢复。</p>{/if}
  <p>文件快照覆盖工作区内已记录的路径。网络请求、后台服务等外部副作用需单独核对。</p>
</div>
