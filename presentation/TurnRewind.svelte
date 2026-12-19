<!-- Display verified file coverage. The host independently enforces conflicts and revision checks. -->
<script lang="ts">
  import type {RewindInfo,RewindChoice} from './turn-types.ts';
  let {preview,choice}:{preview:RewindInfo;choice?:RewindChoice}=$props();
  let revert=$state<HTMLInputElement>();
  /** A plain undo or a conversation-only action never opts into file rollback implicitly. */
  export function revertFiles(){return revert?.checked===true;}
</script>

<div class="modal-body">
  {#if choice}<p>操作涉及当前轮及后续 {choice.following} 轮。</p>{/if}
  <details open>
    <summary>已记录 {preview.files.length} 项文件快照</summary>
    <ul>{#each preview.files as file}<li>{file.via==='shell'?'命令':'文件工具'} · {file.path}</li>{/each}</ul>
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
  {#if choice?.hasFiles}
    <label><input type="checkbox" checked bind:this={revert}/> 同时撤销这些轮次的文件改动</label>
  {/if}
</div>
