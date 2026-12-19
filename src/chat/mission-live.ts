/** Local operator's latest-turn view. Never send a transcript, a raw event or a tool payload. */
import { createHash, randomUUID } from 'node:crypto';
import { redact } from '../security/policy.ts';
import type { MissionAccess, MissionCard, MissionOptions } from './mission-control.ts';
import type { MissionCursor, MissionScope } from './mission-control-projection.ts';
import type { ChatEvent, ChatStore, Conversation, Turn, TurnBlock } from './types.ts';

export type LiveCursor = MissionCursor & { aclVersion: string };
type Cards = (access: MissionAccess, owner: Conversation, turn: Turn) => MissionCard[];
type ScopeAccess = (access: MissionAccess, scope: MissionScope) => MissionAccess;
type Receipt = { receiptId: string; resourceId: string; resourceVersion: string; action: string; status: string };
type Routing = { dispatched?: boolean; expert?: string; fingerprint?: string; why?: string; fallback?: string; modelId?: string; originalModelId?: string };
const sensitive = /(?:password|secret|token\s*[:=]|api[_-]?key|bearer\s|private.key|credential|密钥|口令|密码|验证码|令牌|授权码|sk-[\w-]{8,})/iu;

/** Keep the display string bounded and scrub credentials before extracting a suffix. */
function display(value: string, length = 240) {
  return redact(value).replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]').replace(/[\u0000-\u001f]+/g, ' ').slice(-length);
}

/** Only fully visible, ordinary local questions may be settled away from the main window. */
export function inlineQuestion(owner: Conversation, block: Extract<TurnBlock,{kind:'question'}>) {
  const safe = (s: string) => !!s.trim() && s.length <= 160 && !sensitive.test(s) && display(s) === s;
  return owner.origin === 'user' && !block.learning && !block.cancelled && block.answer === undefined
    && safe(block.question) && (!block.choices || block.choices.length <= 12 && block.choices.every(safe));
}

/** Only host budget confirmations and plain read targets have sufficient safe context for inline consent. */
function approvalView(block: Extract<TurnBlock, { kind: 'approval' }>, local: boolean) {
  const name = display(block.toolName, 80);
  const text = block.summary.trim();
  const budget = name === 'turn_budget' && /^(?:本轮已用 \d+ tokens，预算间隔 \d+。继续本轮吗？|后台复盘所在轮次已用 \d+ tokens，继续当前复盘吗？)$/u.test(text);
  const read = name === 'read' && /^[\p{L}\p{N}_. -]{1,100}$/u.test(text) && !/(?:\.env|\.pem|\.key|id_rsa|\.ssh|\.npmrc)/iu.test(text);
  const status = ['bash', 'powershell'].includes(name) && /^(?:审批原因：[^\r\n]+\n)?运行命令：git status$/u.test(text);
  const requiresMain = !local || !!block.impact || sensitive.test(text) || !(budget || read || status);
  const summary = requiresMain ? '请在主窗口核对操作、影响范围和敏感内容后审批'
    : budget ? text : status ? '只读查看 Git 工作区状态，不修改文件' : `请求读取文件 ${text}`;
  return { id: block.approvalId, name, summary, requiresMain };
}

/** Limit route explanations to labels, never arbitrary provider errors, rejected candidates or prompts. */
function routingUpdate(event: ChatEvent, route: Routing) {
  if (event.type === 'expert_routed') {
    const { expert, fingerprint, reason, dispatched } = event.payload;
    if (!/^[\p{L}\p{N}_.-]{1,64}$/u.test(expert) || sensitive.test(expert)) return;
    route.expert = expert;
    route.dispatched = dispatched;
    route.fingerprint = /^[a-f0-9]{64}$/i.test(fingerprint) ? fingerprint : undefined;
    route.why = ['本地裁决', '语义消歧选中'].includes(reason) ? reason : dispatched ? '已按专家路由派发' : '专家路由未派发';
  } else if (event.type === 'model_routed') {
    const { actualModel, selectedModel, trigger } = event.payload;
    const safe = (value: string) => /^[\w.\-:/]{1,200}$/.test(value) && !sensitive.test(value);
    if (!safe(actualModel)) return;
    if (selectedModel && safe(selectedModel)) route.originalModelId = selectedModel;
    route.modelId = actualModel;
    if (trigger === 'fallback') route.fallback = `兜底切换至 ${actualModel}`;
    if (!route.why && ['turn', 'resume', 'skill-router', 'automation-rule', 'fallback'].includes(trigger)) route.why = trigger;
  }
}

/** Retain only allowlisted public labels for the latest turn, even when Console was closed. */
export function rememberRoute(store:ChatStore,event:ChatEvent){
  if(event.type!=='model_routed'&&event.type!=='expert_routed')return;
  const at=address(event);
  if(!at?.turnId)return;
  const key='mission:route:'+at.id;
  const prev=store.getState<{turn:string;value:Routing}>(key);
  const value=prev?.turn===at.turnId?{...prev.value}:{};
  routingUpdate(event,value);
  if(Object.keys(value).length)store.setState(key,{turn:at.turnId,value});
}

/** Missing measurements must not look like zero usage. */
function percent(part: number | null | undefined, total: number | null | undefined) {
  return part != null && part >= 0 && total != null && total > 0 && Number.isFinite(part / total)
    ? Math.round(part * 100 / total) : null;
}

/** Project only public main-thread text and structured status; children never inherit the parent's text channel. */
function liveRow(owner: Conversation, turn: Turn | null, projectId: string | null, controls: MissionCard[], queuedSteers: number,
  rowVersion: number, route: Routing, liveBlocks?: readonly TurnBlock[]) {
  const blocks = liveBlocks ?? turn?.blocks ?? [];
  const usage = turn?.usage;
  const local = !owner.origin.startsWith('bot:');
  const approvals = blocks.flatMap(b => b.kind === 'approval' && b.decision === 'pending'
    ? [approvalView(b, local)] : []);
  controls = controls.filter(card => !['approve', 'deny'].includes(card.action)
    || approvals.some(item => item.id === card.resourceId && !item.requiresMain));
  const questions = blocks.flatMap(b => b.kind === 'question' && b.answer === undefined && !b.cancelled
    ? [{ id: b.questionId, ...(inlineQuestion(owner,b)
      ? { question:b.question, ...(b.choices && { choices:b.choices }) }
      : { question:'请在主窗口查看并回答问题' }) }] : []);
  const tools = blocks.flatMap(b => b.kind === 'tool' && b.status === 'running' ? [{ id: b.id, name: display(b.name, 80) }] : []);
  const children = blocks.flatMap(b => b.kind === 'subagent' ? [{
    agentId: b.agentId, agentType: display(b.agentType, 80), role: display(b.agentType, 80), status: b.status,
    phase: b.status === 'running' && b.agentType === 'verify' ? 'verifying' : b.status, modelId: b.modelId,
  }] : []);
  // Subagent writers publish their running card only after admission. Persisted or rejected requests are not leases.
  const writers = liveBlocks?.flatMap(b => b.kind === 'subagent' && b.status === 'running' && b.delegation?.writer
    && !b.delegation.rejected && b.delegation.files.length ? [`${display(b.agentId, 64)} · ${b.delegation.files.length} 个写入范围`] : []) ?? [];
  const waiting = turn?.status === 'running' && !!(approvals.length || questions.length);
  const state = !turn ? 'idle' : waiting ? 'waiting' : turn.status === 'done' ? 'completed' : turn.status === 'error' ? 'failed' : turn.status;
  const output = local ? blocks.findLast(b => b.kind === 'text') : undefined;
  const protocol = !!output && /^\s*<(?:tool_call(?:_[\w-]+)?|function=[^>]+)>/i.test(output.text);
  const excerpt = output && !protocol && !sensitive.test(output.text) ? display(output.text) : null;
  const activity = blocks.findLast(b => b.kind === 'text' || b.kind === 'thinking');
  const phase = turn?.status === 'aborted' ? 'cancelled' : turn?.status !== 'running' ? state
    : approvals.length ? 'awaiting_approval' : questions.length ? 'awaiting_answer'
    : turn.operatorPause === 'paused' ? 'paused' : children.some(c => c.agentType === 'verify' && c.status === 'running') ? 'verifying'
    : tools.length ? 'tool_running'
    : activity?.kind === 'thinking' && !activity.endedAt ? 'thinking' : activity?.kind === 'text' ? 'streaming' : 'running';
  const inputTokens = usage ? usage.input + usage.cacheRead + usage.cacheWrite : null;
  return {
    id: turn?.id ?? owner.id, conversationId: owner.id, sessionId: owner.id, projectId, turnId: turn?.id ?? null, agentId: 'main', rowVersion,
    title: !local ? 'Bot 会话' : sensitive.test(owner.title) ? '敏感会话' : display(owner.title), mode: local ? owner.mode : 'bot', state, phase, waiting,
    updatedAt: Date.parse(turn?.endedAt ?? turn?.startedAt ?? owner.updatedAt), operatorPause: turn?.operatorPause ?? null,
    approvals, questions, tools, inFlightTools: tools.length, queuedSteers, controls, children,
    protocol, excerpt, text: output && excerpt !== null ? { blockId: output.id, offset: Math.max(0, output.text.length - excerpt.length), text: excerpt } : null,
    dispatched: route.dispatched ?? null, expert: route.expert ?? null, fingerprint: route.fingerprint ?? null, why: route.why ?? null, fallback: route.fallback ?? null,
    lease: writers.length ? writers.join('，') : null,
    originalModelId: route.originalModelId ?? turn?.modelId ?? null, modelId: route.modelId ?? turn?.modelId ?? null,
    contextTokens: usage?.contextTokens ?? null, contextWindow: usage?.contextWindow ?? null,
    contextPercent: percent(usage?.contextTokens, usage?.contextWindow), cachePercent: percent(usage?.cacheRead, inputTokens),
    cacheRead: usage?.cacheRead ?? null, inputTokens,
  };
}

type LiveRow = ReturnType<typeof liveRow> & { billing?:{costs:{currency:string;amount:number;estimated:boolean}[];missing:number}; usageBudget?:ReturnType<NonNullable<MissionOptions['engine']['usageBudget']>>; observedTokens?:number; plugin?:import('./types.ts').KernelPayloads['plugin_job']; receipt: Receipt | null };
export type LiveFrame = { kind: 'snapshot' | 'delta'; rows: LiveRow[]; cursor: LiveCursor;
  schemaVersion: 1; eventId: string; fromSeq: number; toSeq: number; publishedAt: number; chunk?: { index: number; total: number } };

/** Bind cursors to the host principal independently of the client-supplied scope. */
function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/** Extract addresses only. Even a delta with field=text may belong to a thinking block. */
function address(event: ChatEvent) {
  if (event.visibility === 'private' || (event.agent_id && event.agent_id !== 'main')) return;
  if (event.type === 'turn') return { id: event.turn.conversationId, turnId: event.turn.id };
  if (event.type === 'conversation') return { id: event.conversation.id, turnId: null };
  if (event.type === 'plugin_job') return {id:event.conversationId,turnId:null};
  if (event.type === 'conversation_deleted') return { id: event.conversationId, turnId: null };
  // Only committed mission receipts attach an address to the generic automation notification.
  if (event.type === 'automation_changed') {
    if ('conversationId' in event && typeof event.conversationId === 'string'
      && 'turnId' in event && typeof event.turnId === 'string') return { id: event.conversationId, turnId: event.turnId };
    return;
  }
  if (!('conversationId' in event) || !event.conversationId) return;
  if (event.type === 'block' || event.type === 'delta' || event.type === 'usage' || event.type === 'usage_step'
    || event.type === 'usage_live') {
    return { id: event.conversationId, turnId: event.turnId };
  }
  if ('payload' in event && 'turnId' in event.payload && event.payload.turnId
    && (event.type.startsWith('steer_') || ['model_routed', 'expert_routed', 'tool_slow', 'tool_skipped'].includes(event.type))) {
    return { id: event.conversationId, turnId: event.payload.turnId };
  }
}

/** A linked workbench sees only the last visible turn per authorized conversation. */
export function createMissionLive(options: MissionOptions, cards: Cards, scopedAccess: ScopeAccess,
  receiptFor: (turn: Turn, access: MissionAccess, owner: Conversation) => Receipt | null) {
  const { store, bus, engine, projectIdFor } = options;
  const principals = new WeakMap<MissionAccess, string>();
  const latest = store.db.prepare(`SELECT id FROM turns WHERE conversation_id = ?
    AND CASE WHEN json_valid(json) THEN NOT COALESCE(json_extract(json, '$.hidden'), 0) ELSE 0 END
    ORDER BY rowid DESC LIMIT 1`);
  const ledger = store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='usage_steps'").get()
    ? store.db.prepare(`SELECT currency, sum(CASE WHEN cost>=0 THEN cost END) amount,
      max(cost_source='catalog') estimated, sum(CASE WHEN cost>=0 AND length(currency)=3 THEN 0 ELSE 1 END) missing,
      max(stage='main') main, sum(CASE WHEN tokens_reported=1 OR input+output+cache_read+cache_write>0
      THEN input+output+cache_read+cache_write END) tokens
      FROM usage_steps WHERE conversation_id=? AND turn_id=? GROUP BY currency`) : null;
  // The persisted turn may predate late review steps and the gateway's price correction.
  // Read tokens and charges together so both sides describe the same ledger snapshot.
  function charges(turn:Turn){
    const rows=ledger?.all(turn.conversationId,turn.id)??[];
    let missing=0,observed:number|null=null;
    const costs=rows.flatMap(row=>{
      missing+=Number(row.missing);
      if(typeof row.tokens==='number')observed=(observed??0)+row.tokens;
      if(typeof row.amount!=='number')return [];
      if(typeof row.currency!=='string'||!/^[A-Z]{3}$/.test(row.currency)){missing=Math.max(1,missing);return []}
      return [{currency:row.currency,amount:row.amount,estimated:!!row.estimated}];
    });
    const legacy=turn.legacyMainUsage??(!rows.some(r=>r.main)?turn.usage:null);
    if(legacy?.costUSD!=null&&legacy.costUSD>0)costs.push({currency:'USD',amount:legacy.costUSD,estimated:false});
    else if(legacy)missing++;
    if(legacy)observed=(observed??0)+legacy.totalTokens+(!rows.length?(legacy.childTokens??0)+(legacy.reviewTokens??0):0);
    return {billing:{costs,missing},observed};
  }
  return function subscribeLive(access: MissionAccess, scope: MissionScope, since: LiveCursor | undefined,
    write: (frame: LiveFrame, retryPage?: () => void) => unknown, stop: () => void) {
    const allowed = scopedAccess(access, scope);
    if (!principals.has(access)) principals.set(access, randomUUID());
    const stamp = digest([principals.get(access), scope.scope, scope.conversationId, scope.projectId, 'live']);
    const routes = new Map<string, Routing>();
    const pending = new Map<string, { row: LiveRow; bytes: number }>();
    let pendingBytes = 0;
    const permissions = new Map<string, string>();
    const grants = (owner: Conversation) => digest([projectIdFor(owner), owner.permission, owner.archived, owner.origin]);
    let timer: NodeJS.Timeout | undefined;
    let watermark = 0, seen = 0, through = 0;
    let aclVersion = '';
    let initializing = true, closed = false;

    /** Live blocks are host-owned and can lead the periodic SQLite flush by up to half a second. */
    function read(owner: Conversation, seq: number, target?: string | null, blockId?: string): LiveRow | undefined {
      const plugin=options.latestPlugin?.(owner.id);
      const id = latest.get(owner.id)?.id;
      if (target && id !== target) return;
      const turn = typeof id === 'string' ? store.getTurn(id) : null;
      if (!turn && !target && owner.lastStatus === 'idle') {
        return { ...liveRow(owner, null, projectIdFor(owner), [], 0, seq, {}), ...(plugin&&{plugin}), receipt: null };
      }
      if (!turn || turn.hidden || turn.conversationId !== owner.id) return;
      const context = turn.status === 'running' ? engine.extensionContext?.(owner.id, turn.id) : undefined;
      const blocks = context?.currentBlocks?.();
      if (blocks?.length) turn.blocks = [...blocks];
      if (blockId !== undefined && !turn.blocks.some(block => block.id === blockId && block.kind === 'text')) return;
      const queue = turn.status === 'running' ? engine.steerQueue?.(owner.id) ?? [] : [];
      const queued = queue.filter(s => s.turnId === turn.id && (s.status === 'queued' || s.status === 'requeued')).length;
      const saved=store.getState<{turn:string;value:Routing}>('mission:route:'+owner.id);
      const routing = {...(saved?.turn===turn.id?saved.value:{}),...routes.get(turn.id)};
      const row = liveRow(owner, turn, projectIdFor(owner), cards(allowed, owner, turn), queued, seq, routing, blocks?.length ? blocks : undefined);
      row.modelId = context?.activeModelId?.() ?? row.modelId;
      const usageBudget=engine.usageBudget?.(turn.id),u=turn.usage;
      const {billing,observed}=charges(turn);
      const observedTokens=observed??(u?u.totalTokens+(u.childTokens??0)+(u.reviewTokens??0):null);
      return { ...row, billing, ...(usageBudget&&{usageBudget}), ...(observedTokens!==null&&Number.isSafeInteger(observedTokens)&&{observedTokens}), ...(plugin&&{plugin}), receipt: receiptFor(turn, allowed, owner) };
    }

    /** Retain only an address plan across drain. A new event or ACL revision invalidates the partial snapshot. */
    function retry(frame: Omit<LiveFrame, 'rows'>, plan: string[][], start: number): () => void {
      return () => {
        if (closed) return;
        if (bus.lastSeq !== frame.toSeq || frame.cursor.aclVersion !== aclVersion) return rebuild();
        for (let index = start; index < plan.length; index++) {
          const rows: LiveRow[] = [];
          for (const id of plan[index]!) {
            const owner = store.getConversation(id);
            if (!owner || !allowed(owner) || permissions.get(id) !== grants(owner)) return rebuild();
            const row = read(owner, frame.toSeq);
            if (!row) return rebuild();
            rows.push(row);
          }
          if (write({ ...frame, rows, chunk: { index, total: plan.length } }, retry(frame, plan, index)) === false) break;
        }
      };
    }

    /** Each frame commits exactly the interval that was projected, never a later global watermark. */
    function publish(kind: LiveFrame['kind'], rows: LiveRow[], seq: number): void {
      const cursor = { scope: stamp, generation: bus.generation, watermark: seq, aclVersion };
      const fromSeq = kind === 'snapshot' ? 0 : Math.min(seq, watermark + 1);
      watermark = seq;
      const frame = { kind, cursor, schemaVersion: 1 as const, fromSeq, toSeq: seq, publishedAt: Date.now(), eventId: randomUUID() };
      const pages: LiveRow[][] = [[]];
      let bytes = 0;
      // Allow space for JSON framing, cursor and multi-byte characters. No individual row may bypass the limit.
      for (const row of rows) {
        const size = Buffer.byteLength(JSON.stringify(row)) + 1;
        if (size > 255 * 1024) { stop(); return; }
        if (bytes + size > 255 * 1024) { pages.push([]); bytes = 0; }
        pages.at(-1)!.push(row);
        bytes += size;
      }
      const plan = pages.length > 1 ? pages.map(page => page.map(row => row.conversationId)) : [];
      for (const [index, page] of pages.entries()) {
        if (closed) return;
        if (index && bus.lastSeq !== seq) return rebuild();
        const retryPage = index ? retry(frame, plan, index) : undefined;
        if (write({ ...frame, rows: page, ...(pages.length > 1 ? { chunk: { index, total: pages.length } } : {}) }, retryPage) === false) break;
      }
    }

    /** Only route labels tied to this main turn can reach the row. */
    function route(event: ChatEvent, turnId: string | null) {
      if (!turnId || (event.type !== 'expert_routed' && event.type !== 'model_routed')) return;
      const value = routes.get(turnId) ?? {};
      routingUpdate(event, value);
      routes.set(turnId, value);
      if (routes.size > 2000) routes.delete(routes.keys().next().value!);
    }

    /** Replay ring addresses against the current host rather than replaying raw bodies. */
    function rebuild(previous?: LiveCursor): void {
      initializing = true;
      pending.clear();
      pendingBytes = 0;
      if (timer) clearTimeout(timer);
      timer = undefined;
      seen = bus.lastSeq;
      const owners = store.listConversations().filter(owner => allowed(owner));
      const admitted = new Map(owners.map(owner => [owner.id, owner]));
      permissions.clear();
      for (const owner of owners) permissions.set(owner.id, grants(owner));
      aclVersion = digest([...permissions.entries()].sort());
      const changed = new Set<string>();
      let resume = previous && previous.generation === bus.generation && previous.scope === stamp && previous.aclVersion === aclVersion
        && previous.watermark >= bus.replayFloor && previous.watermark <= seen;
      let expected = bus.replayFloor + 1;
      for (const event of bus.since(bus.replayFloor)) {
        if (event.seq !== expected++) resume = false;
        const target = address(event);
        if (!target || !admitted.has(target.id)) continue;
        route(event, target.turnId);
        if (previous && event.seq! > previous.watermark) changed.add(target.id);
      }
      if (expected !== seen + 1) resume = false;
      const rows: LiveRow[] = [];
      for (const owner of owners) {
        if (resume && !changed.has(owner.id)) continue;
        const row = read(owner, seen);
        if (row) rows.push(row);
        else if (resume) return rebuild();
      }
      watermark = resume ? previous!.watermark : 0;
      publish(resume ? 'delta' : 'snapshot', rows, seen);
      initializing = false;
      if (bus.lastSeq !== seen) for (const event of bus.since(seen)) deliver(event);
    }

    /** Capture a row before the next boundary can mutate its blocks. */
    function flush() {
      if (timer) clearTimeout(timer);
      timer = undefined;
      if (!pending.size || closed) return;
      const rows = [...pending.values()].map(item => item.row);
      pending.clear();
      pendingBytes = 0;
      for (const row of rows) {
        const owner = store.getConversation(row.conversationId);
        if (!owner || !allowed(owner) || permissions.get(owner.id) !== grants(owner)) return rebuild();
      }
      publish('delta', rows, through);
    }

    /** Bound coalescing to progress only. Controls, waiting and terminal events are synchronous fences. */
    function deliver(event: ChatEvent) {
      if (closed || initializing || (event.seq !== undefined && event.seq <= seen)) return;
      if (event.seq !== seen + 1) return rebuild();
      seen = event.seq;
      const target = address(event);
      if (!target) return;
      const owner = store.getConversation(target.id);
      const current = owner && allowed(owner) ? grants(owner) : undefined;
      if (permissions.get(target.id) !== current) return rebuild();
      if (!owner || !current) return;
      const progress = (event.type==='plugin_job'&&event.payload.state==='running') || event.type === 'delta' || event.type === 'usage' || event.type === 'usage_live' || event.type === 'usage_step'
        || (event.type === 'block' && ['text', 'thinking', 'subagent', 'tool'].includes(event.block.kind));
      if (!progress) flush();
      route(event, target.turnId);
      const row = read(owner, seen, target.turnId, event.type === 'delta' ? event.blockId : undefined);
      if (!row) {
        if (event.type === 'turn' || event.type === 'conversation') return rebuild();
        return;
      }
      row.updatedAt = Date.now();
      if (row.state === 'running' && !row.operatorPause) {
        if (event.type === 'steer_blocked') row.phase = 'blocked';
        if (event.type === 'steer_fallback' || (event.type === 'model_routed' && event.payload.trigger === 'fallback')) row.phase = 'fallback';
        if (event.type === 'steer_preempt_started' || event.type === 'expert_routed') row.phase = 'rerouting';
      }
      if (!progress) return publish('delta', [row], seen);
      // Limit even the 90 ms merge window: a fan-out burst must not build an unbounded intermediate batch.
      const bytes = Buffer.byteLength(JSON.stringify(row)) + 1;
      const previous = pending.get(owner.id)?.bytes ?? 0;
      if ((!previous && pending.size >= 256) || pendingBytes - previous + bytes > 255 * 1024) flush();
      pendingBytes += bytes - (pending.get(owner.id)?.bytes ?? 0);
      pending.set(owner.id, { row, bytes });
      through = seen;
      timer ??= setTimeout(() => { try { flush(); } catch { stop(); } }, 90);
    }

    const off = bus.subscribe(event => { try { deliver(event); } catch { stop(); } });
    const cleanup = () => {
      closed = true;
      if (timer) clearTimeout(timer);
      pending.clear();
      off();
    };
    try { rebuild(since); } catch (error) {
      cleanup();
      throw error;
    }
    return cleanup;
  };
}
