<!-- A locked continuation shows only the host-approved summary, with no transfer controls. -->
<script lang="ts">
  import type {RelayInfo} from './turn-types.ts';
  let {info}:{info:RelayInfo}=$props();
</script>

<div class="modal-body">
  <p>本轮模型：{info.modelId||'未确认'}</p>
  {#if info.successors.length}
    <ol class="modal-list" aria-label="个人接力顺序">
      {#each info.successors as next}
        <li>{next} · {info.ids.includes(next)?'待宿主核验':'当前目录不可用'}</li>
      {/each}
    </ol>
  {:else}
    <p>当前模型没有指定后继。</p>
  {/if}
  <p>发送范围：会话上下文、工具回执、附件 {info.total} 份（图片 {info.images} 张）。</p>
  {#if info.risky}<p>高风险任务换模前需额外确认目标模型和操作权限。</p>{/if}
  {#if info.images}<p>图片发送前需额外确认接收方和附件范围。</p>{/if}
  <p>{info.pinned?'带图片的计划只能用原模型继续。':'尚无有效的数据交接和预算授权，换模已锁定。'}</p>
</div>
