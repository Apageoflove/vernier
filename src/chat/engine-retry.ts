import { backoffMs, classifyModelError, errorKindLabel, isWaitable, missingUpstream, retryAfterMs, type ModelErrorKind } from './errors.ts';
import type { ImageInput } from './engine-input.ts';
import type { Live, Run } from './engine.ts';
import type { ChatSettings, ModelCatalog } from './types.ts';
import { relayDecision } from './relay-policy.ts';

export function createRetry(options: { settings: () => ChatSettings; retryBaseMs: number; retryMaxWaitMs: number;
  catalog?: ModelCatalog;
  health?:(run:Run,id:string)=>ReturnType<import('./adaptive-health.ts').RouteHealth['peek']>&{
    confirmed:boolean;locked?:boolean;
  };
  /** Hosts may restrict the resume prompt to a classified reason, without exposing the provider response. */
  resumeReason?: (kind: ModelErrorKind) => string;
  recoveryAllowed?:(run:Run)=>boolean;
  reserveRelay?: (run: Run, id: string) => boolean;
  switchToFallback: (run: Run, live: Live, id: string, kind: ModelErrorKind) => Promise<boolean> }) {
  const { retryBaseMs, retryMaxWaitMs, switchToFallback } = options;
  /**
   * Prompt, then resume the same pi session after rate-limit or overload errors: wait (Retry-After, else exponential
   * backoff) up to retryMaxWaitMs in total, and switch to the fallback model after enough failures.
   */
  async function promptWithRecovery(run: Run, live: Live, text: string, images: ImageInput[] = []) {
    await live.session.prompt(text, { expandPromptTemplates: false, ...(images.length ? { images } : {}) });
    const engineSettings = options.settings().engine;
    let waited = 0;
    let nominalWaited = 0;
    let attempt = 0;
    let failures = 0;
    let switched = false;
    for (;;) {
      if (run.controller.signal.aborted || run.lastStopReason !== 'error' || !run.errorMessage) return;
      if(run.routeBinding&&((run.routeRetries??0)>=2||!options.recoveryAllowed?.(run))){
        run.sink.upsert({kind:'notice',id:'notice:adaptive-hold',text:'已暂停自动恢复，请核对回执、授权和重试次数'});
        return;
      }
      const error = run.errorMessage;
      const health=options.health?.(run,live.model.id);
      if(health&&(!health.confirmed||health.state==='unbound'||health.cause==='auth'||health.locked)){
        run.sink.upsert({kind:'notice',id:'notice:health',text:!health.confirmed?'尚有请求未核账，已暂停自动恢复':
          '服务范围、凭据或任务授权需要确认，已暂停自动恢复'});
        return;
      }
      const classified=classifyModelError(error);
      const kind=classified==='auth'||classified==='context_length'||classified==='invalid_request'?classified:
        health?.cause==='quota'?'quota':classified;
      failures++;
      const fallbackId = run.automatic ? run.automatic.alternate?.id : engineSettings.fallbackModelId;
      const catalog = options.catalog;
      const checked = !!(run.automatic && catalog?.autoPool && !health && !run.routeBinding);
      const unavailable = checked && kind==='invalid_request' && missingUpstream(error);
      if (checked && (unavailable || kind==='quota' || kind==='auth')) {
        catalog?.holdAuto?.(live.model.id);
        run.sink.upsert({kind:'notice',id:'notice:auto-held',text:
          'Auto · '+(unavailable?'上游没有可用服务商':errorKindLabel[kind])+'，该线路暂停 15 分钟'});
      }
      const fallbackDue = unavailable || kind === 'quota' || (failures >= engineSettings.fallbackAfter && (isWaitable(kind) || kind === 'network'));
      const order = catalog?.relayOrder;
      if (fallbackDue && order?.length && order.includes(live.model.id)) {
        // Never use a stale single-model preference to bypass the operator's ordered policy.
        const hold = (reason: string) => {
          run.sink.upsert({ kind:'notice', id:'notice:relay', text:`接力已挂起 · ${reason}` });
        };
        const turn = run.turn;
        if (turn.outcome === 'unconfirmed' || turn.blocks.some(block => block.kind === 'tool' && block.status === 'running')) return hold('先核对尚无回执的操作');
        const decision = relayDecision(order, {
          current: live.model.id, context: run.usage.contextTokens ?? turn.usage?.contextTokens ?? 0,
          output: live.model.maxOutputTokens, api: live.model.api, tools: true,
          image: turn.attachments.some(a => a.kind === 'image') || !!turn.messages?.some(m => m.attachments.some(a => a.kind === 'image')),
          critical: run.access === 'edit' || !!turn.planReview || run.manualProject !== true,
        }, id => {
          const state=options.health?.(run,id);
          if(state&&(!state.confirmed||state.locked||!['ready','probe'].includes(state.state)))return;
          return catalog?.relayTarget?.(id);
        });
        if (decision.action === 'hold') return hold(decision.reason);
        if (decision.action === 'confirm') return hold(`需本人确认本轮交接至 ${decision.id} 的内容和权限`);
        if (options.reserveRelay?.(run, decision.id) !== true) return hold('尚未取得接力预算');
        if (run.controller.signal.aborted || !await switchToFallback(run,live,decision.id,kind)) return hold('模型切换未确认');
        if (run.controller.signal.aborted || live.model.id !== decision.id) return hold('服务身份已变更');
        failures = 0;
        await resumeAfterError(run,live,kind,'保留已确认进度');
        continue;
      }
      if (!health && !switched && fallbackId && fallbackId !== live.model.id && fallbackDue && await switchToFallback(run, live, fallbackId, kind)) {
        switched = true;
        failures = 0;
        // Never pass a raw gateway error, provider id or request id to another provider.
        await resumeAfterError(run, live, kind, checked ? '上游线路暂不可用' : error);
        continue;
      }
      if (!isWaitable(kind)) return;
      attempt++;
      // A positive hint changes the countdown, never the number of retries available across models.
      const nominal = backoffMs(attempt, Math.max(1, retryBaseMs));
      const delay = Math.max(health?.waitMs??0,retryAfterMs(error) || nominal);
      if (!Number.isFinite(retryMaxWaitMs) || !(waited + delay <= retryMaxWaitMs && nominalWaited + nominal <= retryMaxWaitMs)) {
        run.sink.upsert({ kind: 'notice', id: 'notice:wait:giveup', text: `模型${errorKindLabel[kind]}，已自动等待 ${Math.round(waited / 1000)} 秒仍未恢复，停止自动继续；可以稍后点“继续”。` });
        return;
      }
      if (!(await countdown(run, delay, kind, attempt))) return;
      const fresh=options.health?.(run,live.model.id);
      if(fresh&&(!fresh.confirmed||fresh.locked||!['ready','probe'].includes(fresh.state)))return;
      waited += delay;
      nominalWaited += nominal;
      await resumeAfterError(run, live, kind, error);
    }
  }

  async function resumeAfterError(run: Run, live: Live, kind: ModelErrorKind, error: string) {
    if(run.routeBinding){
      if(!options.recoveryAllowed?.(run))throw Error('等待期间恢复条件已变更');
      run.routeRetries=(run.routeRetries??0)+1;
    }
    run.errorMessage = null;
    run.lastStopReason = null;
    const reason = options.resumeReason?.(kind) ?? `${errorKindLabel[kind]}：${error.slice(0, 300)}`;
    await live.session.prompt(resumeText(reason), { expandPromptTemplates: false });
  }

  /**
   * Visible, abortable wait; the idle watchdog is paused meanwhile.
   *
   * S3 (T11): a steer that arrives during the wait ends it early. The wait listens to a second, independent
   * signal, so cancelling it never aborts the turn: `run.controller` stays untouched and only the sleeping
   * stops. True means the retry is due, whether the deadline passed or a steer cut the wait short.
   */
  async function countdown(run: Run, ms: number, kind: ModelErrorKind, attempt: number): Promise<boolean> {
    const id = `notice:wait:${attempt}`;
    const end = Date.now() + ms;
    run.sink.toolStart();
    run.retrying = true;
    const wake = new AbortController();
    run.steerWake = wake;
    try {
      while (!run.controller.signal.aborted && !wake.signal.aborted) {
        const left = end - Date.now();
        run.sink.upsert({ kind: 'notice', id, text: left > 0
          ? `模型${errorKindLabel[kind]}，${Math.ceil(left / 1000)} 秒后自动继续（第 ${attempt} 次）`
          : `模型${errorKindLabel[kind]}，已自动继续（第 ${attempt} 次）` });
        if (left <= 0) return true;
        await abortableDelay(Math.min(1000, left), run.controller.signal, wake.signal);
      }
      // A cancelled backoff is still a retry: the steer is what the next request carries.
      return !run.controller.signal.aborted;
    } finally {
      run.retrying = false;
      run.steerWake = null;
      run.sink.toolEnd();
    }
  }

  return promptWithRecovery;
}

export function resumeText(reason: string): string {
  return `（系统：上一次在完成前中断了，原因：${reason}。请根据上面的对话和工具结果，从中断处继续完成用户原来的要求，不要重复已经完成的步骤；如果其实已经完成，直接给出最终答复。）`;
}

function abortableDelay(ms: number, signal: AbortSignal, wake?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted || wake?.aborted) return resolve();
    const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
    const done = () => { clearTimeout(timer); cleanup(); resolve(); };
    const cleanup = () => { signal.removeEventListener('abort', done); wake?.removeEventListener('abort', done); };
    signal.addEventListener('abort', done, { once: true });
    wake?.addEventListener('abort', done, { once: true });
  });
}
