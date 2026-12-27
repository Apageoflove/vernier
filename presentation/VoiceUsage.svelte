<script lang="ts">
  import {traffic,duration,type VoiceView} from './voice.ts';
  let {view,compact=false}:{view:VoiceView;compact?:boolean}=$props();
  const periods=$derived(compact?['today','month','total'] as const:['today','week','month','total'] as const);
  const labels={today:'今日',week:'近 7 天',month:'本月',total:'累计'};
  const percent=$derived(view.settings.limit?100*view.used/view.settings.limit:0);
</script>
<div class="voice-usage">
  <div class="voice-line"><strong>{view.mask}</strong><code>{view.fingerprint||'—'}</code></div>
  <div class="field-hint">{view.model} · {view.source}</div>
  <div class="voice-stat">
    {#each periods as p}
      {@const s=view[p]}
      <div><span>{labels[p]}</span><b>{duration(s.seconds)}</b><small>{traffic(s.bytes)} · {s.calls} 次</small>
        {#if !compact}<small>成功 {s.successes} · 失败 {s.failures} · 超时 {s.timeouts}</small>{/if}
      </div>
    {/each}
  </div>
  <div class="voice-line"><span>{view.settings.monthly?view.period+' 月度额度':'本地免费额度'}</span><strong>{view.expired?'已过期':view.settings.limit?'剩余 '+duration(view.remaining):view.settings.stop?'待校准':'按量计费'}</strong></div>
  {#if view.estimatedCny!=null&&Number.isFinite(view.estimatedCny)}<div class="voice-line"><span>超额 {duration(view.billable)}</span><strong>预计 ¥{view.estimatedCny.toFixed(5)}</strong></div>{/if}
  <progress max="100" value={view.expired?100:percent} aria-label="免费额度用量"></progress>
  <small>{view.total.estimated?'含 '+view.total.estimated+' 次估算':'回执优先'} · {view.settings.stop?'触顶停用':'允许超额'} · {percent.toFixed(1)}%</small>
</div>
