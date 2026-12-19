/** Local, opt-in replay of host evidence. No transcript, prompt or project path enters the training ledger. */
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setImmediate as yieldToHost } from 'node:timers/promises';
import { lstatSync, writeFileSync } from 'node:fs';
import { join, parse, resolve } from 'node:path';
import { pathKey } from '../platform.ts';
import { projectStore, type ProjectsService } from './projects.ts';
import { readPlainFile, realDirectoryUnder } from './safe-paths.ts';
import type { ReplayRequest } from './learning-http.ts';
import { createTrainingLedger } from './training-ledger.ts';
import type { ChatStore, EventBus, Turn } from './types.ts';

type Host = {runtime:string; store:ChatStore; bus:EventBus; projects:Pick<ProjectsService,'check'>};
type Observation = Parameters<ReturnType<typeof createTrainingLedger>['train']>[0][number];
type Ticket = {projectId:string; conversationId:string; epoch:string; turnId:string; permission:string};
type Recent = {owner:string; source:string; at:number; sample:Observation};
type Consent = {enabled:boolean; epoch:string; at:number; pending:number; recent?:Recent; signature?:string};
const ttl = 30*86400000;
const keyMarker = 'learning-replay:key-digest';
const digest = (value:unknown) => typeof value==='string' && /^[a-f0-9]{64}$/.test(value);

/** Only a verified, unblocked missing output and a host truncation marker support this adjustment. */
function observation(raw:unknown,turn:Turn):Observation|undefined {
  if (!truncation(turn) || !raw || typeof raw!=='object') return;
  const point = raw as {revision:number;inputDigest:string;blocked:boolean;attempts:number;pending:number[];
    files:{pathDigest:string;before:string|null;after:string|null;receipt?:string}[];
    checks:{commandDigest:string;receipt?:string;snapshot?:string}[]};
  if (point.revision!==1 || !digest(point.inputDigest) || point.blocked!==false || ![0,1,2].includes(point.attempts)
    || !Array.isArray(point.files) || !point.files.length || point.files.length>32 || !Array.isArray(point.checks)
    || point.checks.length>12 || !Array.isArray(point.pending) || !point.pending.length || point.pending.length>point.files.length) return;
  const missing = new Set(point.pending);
  const receipts = new Set(turn.blocks.flatMap(b=>b.kind==='tool' && !b.parentToolCallId && b.status==='done'
    && (b.name==='edit' || b.name==='write') && b.id.startsWith('tool:')
    ? [createHash('sha256').update(b.id.slice(5)).digest('hex')] : []));
  if (missing.size!==point.pending.length || point.pending.some(i=>!Number.isInteger(i) || i<0 || i>=point.files.length)
    || new Set(point.files.map(f=>f?.pathDigest)).size!==point.files.length
    || point.files.some((f,i)=>!digest(f?.pathDigest) || (f.before!==null && !digest(f.before))
      || (missing.has(i) ? f.after!==null || f.receipt!==undefined
        : !digest(f.after) || f.before===f.after || !f.receipt || !receipts.delete(f.receipt)))
    || point.checks.some(c=>!digest(c?.commandDigest))) return;
  // The checkpoint verifies the main writer's current permission for each missing output. Never infer an uncovered duty.
  return {expected:point.files.length,present:point.files.length-missing.size,validated:false,pending:false,
    allWritersCovered:true,permission:'allowed',stop:'length'};
}

/** Read host flags, never notice text, arguments, tool results or attachment contents. */
function truncation(turn:Turn) {
  return turn.status==='incomplete' && turn.access==='edit' && !turn.planReview && !turn.operatorPause && !turn.outcome
    && turn.blocks.some(b=>b.kind==='notice' && b.id==='notice:truncated-output')
    && !turn.blocks.some(b=>(b.kind==='tool' && b.status!=='done') || b.kind==='error'
      || (b.kind==='approval' && b.decision!=='allow' && b.decision!=='allow_always')
      || (b.kind==='subagent' && b.status!=='completed'));
}

/** Create once, exclusively. A missing or replaced key after initialization is a recovery case. */
function hostKey(runtime:string,store:ChatStore,create:boolean) {
  const root = resolve(runtime);
  if (!realDirectoryUnder(parse(root).root,root)) throw Error('回放目录不可用');
  const file = join(root,'learning-replay.key');
  const marker = store.getState<string>(keyMarker);
  if (marker === null) {
    if (!create) throw Error('尚未初始化回放密钥');
    const key = randomBytes(32);
    writeFileSync(file,key,{flag:'wx',mode:0o600});
    store.setState(keyMarker,createHash('sha256').update(key).digest('hex'));
    return key;
  }
  const stat = lstatSync(file,{throwIfNoEntry:false});
  const key = stat?.isFile() && stat.nlink===1 && stat.size===32 ? readPlainFile(file)?.buffer : undefined;
  if (!key || key.length!==32 || createHash('sha256').update(key).digest('hex')!==marker) throw Error('回放密钥不可用');
  return key;
}

/** Bind operator actions to an existing, accessible project without seeding the registry from old conversations. */
export function createLearningReplay({runtime,store,projects,bus}:Host) {
  const rows = projectStore(store.db);
  const metadata = store.db.prepare("SELECT json_extract(json,'$.project') AS project, json_extract(json,'$.permission') AS permission FROM conversations WHERE id=? AND json_extract(json,'$.origin')='user'");
  const launches = new Map<string,Ticket>();
  const sends = new AsyncLocalStorage<Omit<Ticket,'turnId'> & {active:boolean}>();
  const busy = new Map<string,number>();
  let tail = Promise.resolve();
  let closed = false;
  const stateKey = (projectId:string) => 'learning-replay:project:'+projectId;
  const sign = (id:string,data:unknown)=>createHmac('sha256',hostKey(runtime,store,false)).update(JSON.stringify([id,data])).digest('hex');

  /** Pending observations and project consent are authenticated separately from the proposal chain. */
  function consent(id:string) {
    const row = store.getState<Consent>(stateKey(id));
    if (!row?.enabled) return row;
    const {signature,...state} = row;
    if (signature!==sign(id,state)) throw Error('回放授权校验失败');
    return state;
  }

  /** Persist only bounded counters and the latest failed, retryable observation. */
  function save(id:string,state:Consent) {
    store.setState(stateKey(id),state.enabled ? {...state,signature:sign(id,state)} : state);
  }

  /** Recheck the physical project on every use. A removed registration cannot inherit an old grant. */
  function projectFor(conversationId:string,checkAccess=true) {
    const meta = metadata.get(conversationId);
    const path = meta?.project;
    const row = typeof path==='string' && rows.byPath(path);
    if (closed || !row || typeof meta?.permission!=='string') throw Error('会话不在允许范围内');
    if (checkAccess) {
      const checked = projects.check(row.path);
      if (!checked.ok || pathKey(checked.path)!==pathKey(row.path)) throw Error('项目不可用');
    }
    return {projectId:row.id,permission:meta.permission};
  }

  /** Recheck the grant after every async boundary, including the ledger's clock check inside its commit transaction. */
  function current(ticket:Ticket) {
    const state = consent(ticket.projectId);
    const host = projectFor(ticket.conversationId);
    if (closed || !state?.enabled || state.epoch!==ticket.epoch || host.projectId!==ticket.projectId || host.permission!==ticket.permission) {
      throw Error('回放已停止');
    }
    return state;
  }

  /** One queue for the entire runtime. A sandbox failure leaves a signed retry point, never a substitute result. */
  function enqueue(ticket:Ticket,sample:Observation|undefined,retry=false) {
    const {projectId:id,conversationId,turnId} = ticket;
    busy.set(id,(busy.get(id)??0)+1);
    tail = tail.then(async()=>{
      await yieldToHost();
      const state = current(ticket);
      const owner = sign(id,[conversationId,ticket.permission]);
      if (!retry) {
        state.pending = Math.min(1000,state.pending+1);
        state.recent = sample ? {at:Date.now(),owner,source:sign(id,[conversationId,turnId]),sample} : undefined;
        save(id,state);
      }
      const last = state.recent;
      if (!last || last.owner!==owner || Date.now()-last.at>=ttl) return;
      const ledger = createTrainingLedger(store.db,{projectId:id,key:hostKey(runtime,store,false),
        now:()=>{ current(ticket); return Date.now(); }});
      await ledger.train([last.sample],{version:'delivery-v2',expiresAt:last.at+ttl});
      const latest = current(ticket);
      if (latest.recent?.source===last.source) {
        latest.pending = Math.max(0,latest.pending-1);
        delete latest.recent;
        save(id,latest);
      }
    }).catch(()=>{ /* The user may retry the last approved failure; never record native error strings. */ })
      .finally(()=>{
        const left = (busy.get(id)??1)-1;
        if (left) busy.set(id,left); else busy.delete(id);
      });
  }

  /** A token belongs to exactly one authenticated send. Detached tasks inherit the expired object only. */
  function localSend<T>(conversationId:string,fn:()=>Promise<T>):Promise<T> {
    // Capture the epoch before the send yields. A failed check must not prevent or repeat a normal send.
    let ticket:Omit<Ticket,'turnId'> & {active:boolean};
    try {
      const host = projectFor(conversationId,false);
      const state = consent(host.projectId);
      if (!state?.enabled) throw Error('回放已关闭');
      ticket = {...host,conversationId,epoch:state.epoch,active:true};
    } catch { return sends.exit(fn); }
    return sends.run(ticket,async()=>{
      try { return await fn(); } finally { ticket.active=false; }
    });
  }

  /** Only a live manual launch and its first terminal event form a pair. Never enumerate previous turns. */
  const unsubscribe = bus.subscribe(event=>{
    if (closed) return;
    if (event.type==='turn_launched') {
      const {conversationId,payload} = event;
      const send = sends.getStore();
      if (!send?.active || send.conversationId!==conversationId) return;
      send.active=false;
      if (event.agent_id || event.visibility==='private' || payload.triggerKind!=='manual' || launches.size>=128) return;
      const {projectId,permission,epoch} = send;
      const ticket = {projectId,permission,epoch,conversationId,turnId:payload.turnId};
      current(ticket);
      launches.set(conversationId,ticket);
      return;
    }
    if (event.agent_id || event.visibility==='private') return;
    if (event.type==='conversation_deleted') launches.delete(event.conversationId);
    if (event.type!=='turn' || event.turn.status==='running') return;
    const turn = event.turn;
    const ticket = launches.get(turn.conversationId);
    if (!ticket || ticket.turnId!==turn.id) return;
    launches.delete(turn.conversationId);
    if (turn.undone || turn.hidden || turn.status==='done' || !turn.endedAt || turn.planReview
      || turn.messages?.some(m=>m.kind!=='initial') || busy.size>=64 || (busy.get(ticket.projectId)??0)>=16) return;
    const state = current(ticket);
    if (!(Date.parse(turn.startedAt)>=state.at && Date.parse(turn.endedAt)>=Date.parse(turn.startedAt))) return;
    const point = store.getState('delivery:'+turn.conversationId+':'+turn.id);
    enqueue(ticket,observation(point,turn));
  });

  /** The local HTTP router is the only caller allowed to change this project setting. */
  function replay(input:ReplayRequest) {
    const {projectId:id,permission} = projectFor(input.conversationId);
    let state = input.action==='disable' ? null : consent(id);
    if (input.action==='enable' || input.action==='disable') {
      const enabled = input.action==='enable';
      if (enabled) hostKey(runtime,store,true);
      if (state?.enabled!==enabled) {
        state = {enabled,epoch:randomUUID(),at:Date.now(),pending:0};
        save(id,state);
      }
    }
    const enabled = state?.enabled===true;
    const ledger = store.getState(keyMarker)===null ? null : createTrainingLedger(store.db,{projectId:id,key:hostKey(runtime,store,false)});
    if (input.action==='revoke') {
      if (!ledger?.revoke(input.id)) throw Error('提案不可撤销');
      if (state) {
        state.epoch=randomUUID();
        delete state.recent;
        save(id,state);
      }
    }
    if (input.action==='replay' && state?.enabled && !busy.has(id) && state.recent
      && state.recent.owner===sign(id,[input.conversationId,permission]) && Date.now()-state.recent.at<ttl) {
      enqueue({projectId:id,conversationId:input.conversationId,turnId:'',epoch:state.epoch,permission},state.recent.sample,true);
    }
    const proposals = (ledger?.list()??[]).slice(-50).reverse().map(entry=>{
      const {key,before,after} = entry.candidate.diff[0]!;
      return {id:entry.id,version:entry.version,expiresAt:entry.expiresAt,status:entry.status,reason:entry.candidate.reason,
        key,before,after,rollbackPoint:entry.rollbackPoint.reference,sources:entry.candidate.sources.length,
        checks:entry.trial.counterexamples.length,regressions:entry.trial.regressions};
    });
    const pending = state?.pending??0;
    const message = !enabled?'项目回放已关闭':busy.has(id)?'正在核查已授权的失败':pending?'有待查记录，仅可重试最近一次可回放故障':'仅生成提案，不会自动生效';
    return {enabled,busy:busy.has(id),pending,message,proposals};
  }
  return {localSend,replay,async close(){closed=true;unsubscribe();launches.clear();await tail;}};
}
