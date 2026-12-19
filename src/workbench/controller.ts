/** Drive operator-approved jobs through the existing Harness commands and persist their progress. */
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { canonicalFile, redact } from '../security/policy.ts';
import type { FileChange, Interaction, ProgressItem } from '../pi/progress.ts';

type Invoke = (action: string, args: Record<string, unknown>, interaction?: Interaction) => Promise<unknown>;
/**
 * Phase A / B4: `awaiting_user` marks a task that is blocked on the operator rather than on a failure.
 *
 * `attention` previously covered both "something went wrong" and "something needs your decision", so the
 * UI could not tell the operator which. `awaiting_user` is a finer-grained label, not a new blocking state:
 * it still maps to `attention` for action gating (see `attentionStage()`), otherwise the frontend's
 * `actionEnabled()` would disable every button and the operator could not answer what they are being asked.
 *
 * This widens the controller's `Stage` ONLY. `src/core/store.ts` keeps its own
 * `TaskStatus = 'ready'|'running'|'paused'|'finished'|'unverified'`; the controller talks to the host over
 * `this.call('status', {id})` rather than through that type, so the two stay independent.
 */
type Stage = 'planned' | 'ready' | 'running' | 'review' | 'attention' | 'awaiting_user' | 'finished';

/**
 * Phase A / B4: the stage operator actions are gated on.
 *
 * `awaiting_user` presents as `attention`, so a task waiting on the operator keeps every action the
 * `attention` stage already allowed.
 */
export function attentionStage(stage: Stage): Stage {
  return stage === 'awaiting_user' ? 'attention' : stage;
}
/** Every operator action the controller accepts; rework and reconcile reopen an attention task. */
export const workbenchActions = ['approve', 'run', 'accept', 'verify', 'followup', 'cancel', 'rework', 'reconcile'] as const;
export type Action = typeof workbenchActions[number];
export type WorkbenchControllerOptions = {
  /**
   * Run different tasks concurrently. Only safe when the invoke function does not hold one
   * process-wide lease for a whole command (cli.ts withLease does today), otherwise a second
   * command blocks the event loop on SQLite and then fails as busy.
   */
  parallel?: boolean;
};
type TurnUsage = {input:number;output:number;cacheRead:number;cacheWrite:number;totalTokens:number};
type TurnBilling = {source:'gateway'|'estimated'|'unknown';costUSD:number|null};
type ProcessTurn = { id:string; role:'lead'|'executor'; modelId:string|null; question:string; startedAt:string; endedAt:string|null; status:'active'|'done'|'error'|'interrupted'; items:ProgressItem[]; changes?:FileChange[]; changesRevision?:number; usage?:TurnUsage; billing?:TurnBilling; answer:string };
type Data = Record<string, unknown>;
type Step = { name: string; detail: string; at: string };
type Task = {
  id: string; project: string; prompt: string; kind: 'large' | 'read'; stage: Stage; updatedAt: string;
  files: string[]; cases: string[]; spec: string; specHash: string; modelId: string | null;
  steps: Step[]; output: string; error: string; receipt: Data | null;
  started: boolean; hadRed: boolean;
  /** Whether the baseline must fail before the executor runs; absent on older tasks, which means true. */
  requireRed?: boolean;
  /** Set only on inspect results when files changed after a finished receipt; never persisted. */
  stale?: boolean;
  processTurns?: ProcessTurn[];
  activeRun?: {id:string;prior:Stage;followup:boolean;stopping:boolean;committing:boolean};
  interruptedRun?: string;
};

/** Accept structured host results only. */
function object(value: unknown): Data {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('宿主结果格式错误');
  return Object.fromEntries(Object.entries(value));
}

/** Read nonempty operator text with a bounded length. */
function field(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 10000) throw new Error(label + '不能为空或超过长度限制');
  return value.trim();
}

/** Read the named workspace inputs without coercing arbitrary JSON. */
function paths(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 256 || !value.every((v) => typeof v === 'string' && v.trim() && !/[\r\n\0]/.test(v))) throw new Error('文件和用例须逐行填写有效路径');
  return [...new Set(value.map((v: string) => v.trim()))];
}

const sourceFile = /\.(?:[cm]?[jt]sx?|py|rs|go|cs|java|cpp?|html|css|vue|svelte)$/i;
const readOnlyCommands = new Set(['receipt', 'status', 'kickoff-show', 'events']);
const longCommands = new Set(['turn', 'run-case']);

/** Explain an early stop in the operator's terms. */
function abortMessage(reason: unknown): string {
  if (reason === 'idle') return '模型 180 秒无响应，本轮已停止。';
  if (reason === 'safety-cap') return '本轮运行超过 30 分钟上限，已停止。';
  if (reason === 'caller') return '模型调用已停止。';
  return '模型调用已中断';
}

/** One request starts a job. Its generated plan and independently collected receipt survive refresh. */
export class WorkbenchController {
  private readonly db: DatabaseSync;
  private readonly lock: DatabaseSync;
  private readonly invoke: Invoke;
  private readonly jobs = new Map<string, Promise<void>>();
  private readonly signals=new Map<string,AbortController>();
  private readonly live = new Map<string,Task>();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly parallel: boolean;
  private tail: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(runtime: string, invoke: Invoke, options: WorkbenchControllerOptions = {}) {
    this.invoke = invoke;
    this.parallel = options.parallel === true;
    this.lock = new DatabaseSync(canonicalFile(runtime, 'workbench-lock.sqlite', { write: true }));
    try { this.lock.exec('BEGIN EXCLUSIVE'); }
    catch { this.lock.close(); throw new Error('这个运行目录已有工作台正在使用'); }
    try {
      this.db = new DatabaseSync(canonicalFile(runtime, 'workbench.sqlite', { write: true }));
      this.db.exec('CREATE TABLE IF NOT EXISTS board_jobs(id TEXT PRIMARY KEY, updated_at TEXT NOT NULL, payload TEXT NOT NULL)');
      for (const row of this.db.prepare('SELECT payload FROM board_jobs').all()) {
        const task: Task = JSON.parse(String(row.payload));
        if (task.stage === 'running') {
          for (const turn of task.processTurns ?? []) if (turn.status === 'active') {
            turn.status='interrupted'; turn.endedAt=new Date().toISOString();
            for (const item of turn.items) if(item.status==='active')item.status='error';
          }
          const resumedStage=task.activeRun?.followup ? task.activeRun.prior : 'attention';
          task.interruptedRun=task.activeRun?.id;delete task.activeRun;
          this.update(task, resumedStage, '上次运行中断', '请核对当前文件和宿主状态。');
        }
      }
    } catch (error) { this.lock.close(); throw error; }
  }

  /** List recent tasks without shipping all model output or receipts on each refresh. */
  hasActiveTasks() { return this.jobs.size > 0; }

  list() {
    const rows = this.db.prepare('SELECT payload FROM board_jobs ORDER BY updated_at DESC').all();
    return { tasks: rows.map(({ payload }) => {
      const { id, prompt, project, kind, stage, updatedAt } = JSON.parse(String(payload)) as Task;
      return { id, prompt, project, kind, stage, updatedAt };
    }) };
  }

  /** Look up only jobs created through this workbench. */
  detail(id: string): Task {
    const active = this.live.get(id);
    if (active) return structuredClone(active);
    const row = this.db.prepare('SELECT payload FROM board_jobs WHERE id=?').get(id);
    if (!row) throw Object.assign(new Error('任务不存在'), { status: 404 });
    return JSON.parse(String(row.payload)) as Task;
  }

  /** Compare a completed task with the host's current filesystem snapshot when it is viewed. */
  async inspect(id: string): Promise<Task> {
    const task = this.detail(id);
    if (task.stage !== 'finished') return task;
    try {
      const receipt = await this.call('receipt', { id });
      if (receipt.status === 'finished' && receipt.changed !== true) return task;
      return { ...task, receipt, stale: true };
    } catch { return task; }
  }

  /** Freeze scope and propose a specification before any model can perform work. */
  async create(args: Data): Promise<Task> {
    if (this.closed) throw new Error('工作台正在关闭');
    const project = field(args.project, '项目路径');
    const prompt = redact(field(args.prompt, '任务描述'));
    const kind = args.kind;
    if (kind !== 'large' && kind !== 'read') throw new Error('请选择只读或修改任务');
    const files = paths(args.files), cases = paths(args.cases);
    if (kind === 'large' && (!files.length || !cases.length)) throw new Error('修改任务需要授权文件和验收用例');
    const modelId = args.modelId === undefined ? null : field(args.modelId, '模型');
    if (modelId !== null && (modelId.length > 200 || /[\s\0]/.test(modelId))) throw new Error('模型编号不能超过 200 个字符或包含空白');
    if (args.requireRed !== undefined && typeof args.requireRed !== 'boolean') throw new Error('requireRed 须为布尔值');
    if (args.inheritRegression !== undefined && typeof args.inheritRegression !== 'boolean') throw new Error('inheritRegression 须为布尔值');
    const requireRed = kind === 'large' ? (args.requireRed ?? files.some((file) => sourceFile.test(file))) : undefined;
    const id = randomUUID();
    const created = await this.call('new', { id, project, prompt, kind, files, cases,
      ...(kind === 'large' ? { requireRed, inheritRegression: args.inheritRegression === true } : {}) });
    const [root, ...allowed] = paths(created.scope);
    const task: Task = { id, project: root, prompt, kind, stage: kind === 'large' ? 'planned' : 'ready',
      updatedAt: '', files: allowed, cases: paths(created.regression), spec: '', specHash: '', modelId,
      steps: [], output: '', error: '', receipt: null, started: false, hadRed: false, ...(requireRed === undefined ? {} : { requireRed }) };
    this.update(task, task.stage, '任务已创建', root);
    if (kind === 'large') {
      try {
        const spec = ['目标：' + prompt.replace(/\s+/g, ' '), '范围：' + allowed.join('、'), '验证：' + task.cases.join('\n'),
          '风险：执行模型可修改列出的文件，验证会运行指定测试。', '回滚：停止任务，核对改动并根据项目的版本记录或备份还原。'].join('\n');
        await this.call('kickoff', { id, spec });
        const proposal = await this.call('kickoff-show', { id });
        task.spec = field(proposal.spec, '开工规格');
        task.specHash = field(proposal.specHash, '规格指纹');
        this.update(task, 'planned', '等待批准', '请核对规格和授权文件。');
      } catch (error) { this.failure(task, error); }
    }
    return this.detail(id);
  }

  /** Reserve the operation synchronously so duplicate requests cannot consume an approval twice. */
  async act(id: string, action: Action, args: Data): Promise<Task> {
    if(action==='cancel'){
      const runId=field(args.runId,'运行编号');
      const live=this.live.get(id);
      if(!live?.activeRun){
        const last=this.detail(id);if(last.interruptedRun===runId)return last;
        throw new Error('这次运行已经结束');
      }
      if(live.activeRun.id!==runId||live.activeRun.committing)throw new Error('当前运行与停止请求不匹配或已进入结项');
      if(!live.activeRun.stopping){
        live.activeRun.stopping=true;
        this.update(live,'running','正在停止','等待已开始的操作收尾。');
        this.signals.get(id)?.abort(new Error('操作员已停止这次运行'));
      }
      return this.detail(id);
    }
    if (this.closed || this.jobs.has(id)) throw new Error('此任务已有操作正在执行');
    const task = this.detail(id);
    const priorStage = task.stage;
    // Phase A / B4: gate on the presented stage, so a task waiting on the operator accepts the same
    // actions as an attention task instead of being refused with "当前状态不能…".
    const gated = attentionStage(task.stage);
    if (action === 'approve') {
      if (gated !== 'planned' || !task.specHash || task.specHash !== args.specHash) throw new Error('批准与当前开工规格不匹配');
    } else if (action === 'run') {
      if (task.kind !== 'read' || !['ready','attention'].includes(gated)) throw new Error('当前状态不能开始只读分析');
    } else if (action === 'accept') {
      if (task.kind !== 'read' || gated !== 'review') throw new Error('没有待确认的分析结果');
      field(args.note, '确认依据');
    } else if (action === 'followup') {
      if (!task.started || !['review','attention','finished'].includes(gated)) throw new Error('请在当前运行结束后追问');
      field(args.question,'追问');
    } else if (action === 'rework') {
      if (!this.reopenable(task)) throw new Error('只有需要处理的修改任务才能返工');
      field(args.note, '返工说明');
    } else if (action === 'reconcile') {
      if (!task.started || gated !== 'attention') throw new Error('只有需要处理的已开始任务才能核对恢复');
    } else if (action !== 'verify' || !this.reopenable(task) || (task.requireRed !== false && !task.hadRed)) {
      throw new Error('当前任务没有可复验的修改');
    }
    task.error = '';
    task.activeRun={id:randomUUID(),prior:priorStage,followup:action==='followup',stopping:false,committing:false};
    const stop=new AbortController();this.signals.set(id,stop);
    this.update(task, 'running', { approve: '已提交批准', run: '开始只读分析', accept: '核对结果', verify: '重新验证', followup:'只读追问', rework:'开始返工', reconcile:'核对恢复' }[action], '');
    this.live.set(id,task);
    const work = action==='followup' ? this.turn(task,'lead',redact(field(args.question,'追问'))).then(()=>this.update(task,priorStage,'追问已答复','')) : this.execute(task, action, args);
    const job = work.catch((error) => {
      if(stop.signal.aborted){
        task.interruptedRun=task.activeRun?.id;
        task.error='操作员已停止运行。已完成的操作已保留，请核对文件和证据。';
        this.update(task, action==='followup'?priorStage:'attention','已停止',task.error);
      } else if(action==='followup') {
        task.error=redact(error instanceof Error?error.message:String(error)).slice(0,2000);
        this.update(task,priorStage,'追问未完成',task.error);
      } else this.failure(task,error);
    }).finally(() => { delete task.activeRun; this.save(task);this.signals.delete(id);this.jobs.delete(id); this.live.delete(id); });
    this.jobs.set(id, job);
    return this.detail(id);
  }

  /** Quiesce submitted jobs before releasing the server ownership lock. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await Promise.allSettled([...this.jobs.values()]);
    await this.tail;
    this.db.close();
    this.lock.close();
  }

  /** Large tasks that started, need attention, and have no finished receipt may be verified or reworked. */
  private reopenable(task: Task): boolean {
    return attentionStage(task.stage) === 'attention' && task.kind === 'large' && task.started && task.receipt?.recordedStatus !== 'finished';
  }

  /**
   * Order host commands. Without parallel mode every command shares one queue, because the
   * host lease is process-wide. In parallel mode reads skip queues, each task has its own queue,
   * and only short writes share a global mutex; model turns and test runs do not hold it.
   */
  private async call(action: string, args: Data, interaction?: Interaction): Promise<Data> {
    const id = String(args.id);
    const signal=this.signals.get(id)?.signal;
    const run = () => {signal?.throwIfAborted();return this.invoke(action, args, interaction ? {...interaction,signal} : undefined);};
    if (!this.parallel) {
      const pending = this.tail.then(run);
      this.tail = pending.then(() => undefined, () => undefined);
      return object(await pending);
    }
    if (readOnlyCommands.has(action)) return object(await run());
    const global = () => {
      if (longCommands.has(action)) return run();
      const pending = this.tail.then(run);
      this.tail = pending.then(() => undefined, () => undefined);
      return pending;
    };
    const pending = (this.queues.get(id) ?? Promise.resolve()).then(global);
    const settled = pending.then(() => undefined, () => undefined);
    this.queues.set(id, settled);
    void settled.then(() => { if (this.queues.get(id) === settled) this.queues.delete(id); });
    return object(await pending);
  }

  /** Run exactly one human-requested action, never automatically repeating an interrupted edit. */
  private async execute(task: Task, action: Action, args: Data): Promise<void> {
    const id = task.id;
    if (action === 'approve') {
      await this.call('approve', { id, specHash: task.specHash });
      await this.call('start', { id });
      task.started = true;
      this.update(task,'running','规格已批准','正在检查修改前的行为。');
      for (const caseId of task.cases) {
        const result = await this.check(task, caseId, 'executor');
        if (result.pass !== true) {
          const isAssertion = result.failedAssertions === true || /failureType: ['"]testCodeFailure['"]/.test(String(result.output));
          if (!isAssertion || Number(result.total) < 1) throw new Error('验收程序未产生有效的失败断言，请检查用例和运行环境。');
          task.hadRed = true;
        }
      }
      if (!task.hadRed && task.requireRed !== false) throw new Error('基线用例已全部通过。请补充能体现目标行为的失败用例，再创建修改任务。');
      this.update(task, 'running', '执行修改', task.hadRed ? '执行席只能访问已批准的文件。' : '基线已通过，本任务不要求先有失败用例。');
      await this.turn(task, 'executor');
    } else if (action === 'rework') {
      this.update(task, 'running', '执行返工', '执行席按返工说明继续修改。');
      await this.turn(task, 'executor', redact(field(args.note, '返工说明')));
    } else if (action === 'reconcile') {
      await this.call('recover', { id, mode: 'reconcile' });
      this.update(task, 'attention', '已核对恢复', '宿主的中断标记和失败计数已复位，可以重新验证或返工。');
      return;
    } else if (action === 'run') {
      if (!task.started) { await this.call('start', { id }); task.started = true; this.save(task); }
      await this.turn(task, 'lead');
      this.update(task, 'review', '等待核对', '请核对分析结果并填写依据。');
      return;
    } else if (action === 'accept') {
      await this.call('accept-read', { id, note: redact(field(args.note, '确认依据')) });
    }
    if (task.kind === 'large') {
      const status = await this.call('status', { id });
      if ((task.requireRed !== false && !task.hadRed) || Number(status.version) < 1) throw new Error('缺少已修改版本的证据，不能结项。');
      for (const actor of ['verifier','lead'] as const) {
        for (const caseId of task.cases) {
          if ((await this.check(task, caseId, actor)).pass !== true) throw new Error('当前版本未通过 ' + caseId);
        }
      }
    }
    this.signals.get(id)?.signal.throwIfAborted();
    if(task.activeRun)task.activeRun.committing=true;
    await this.call('finish', { id });
    task.receipt = await this.call('receipt', { id });
    if (task.receipt.status !== 'finished') throw new Error('宿主验收证据尚不完整');
    this.update(task, 'finished', '验收通过', '回执已保存。');
  }

  /** Collect one independently sourced case result from the host. */
  private async check(task: Task, caseId: string, actor: string): Promise<Data> {
    const run = await this.call('run-case', { id: task.id, case: caseId, actor });
    this.update(task, 'running', { executor: '基线检查', verifier:'独立验证', lead:'主控复验' }[actor] ?? '检查',
      caseId + ' · ' + String(run.passed) + '/' + String(run.total) + ' 通过，退出码 ' + String(run.exitCode));
    return run;
  }

  /** Capture model output separately from test evidence. */
  private async turn(task: Task, role: 'lead'|'executor', question=''): Promise<void> {
    const turns = task.processTurns ??= [];
    const history = turns.slice(-5).map(t=>{
      const answer=t.answer||t.items.filter(i=>i.kind==='answer').map(i=>i.text).join('\n');
      const marker=t.status==='interrupted'?'\n[该轮被中断，已有操作可能生效，请先核对。]':'';
      return (t.question||task.prompt)+'\n'+answer+marker;
    }).join('\n').slice(-9000);
    const turn: ProcessTurn={id:randomUUID(),role,modelId:task.modelId,question,startedAt:new Date().toISOString(),endedAt:null,status:'active',items:[],answer:''};
    turns.push(turn); this.save(task);
    let lastSave = Date.now();
    try {
      const result=await this.call('turn',{id:task.id,role,...(task.modelId?{modelId:task.modelId}:{})},{question,history,onChange:change=>{
        const changes=turn.changes??=[];
        const index=change.net ? changes.findIndex(c=>c.net&&c.path.toLowerCase()===change.path.toLowerCase()) : -1;
        if(change.reverted){if(index<0)return;changes.splice(index,1);}
        else if(index>=0)changes[index]=change;
        else if(changes.length<50)changes.push(change);
        else return;
        turn.changesRevision=(turn.changesRevision??0)+1;
        this.save(task);
      },onProgress:item=>{
        if(this.signals.get(task.id)?.signal.aborted)return;
        const existing=turn.items.find(i=>i.id===item.id);
        const safe={...item,text:redact(item.text).slice(0,24000)};
        if(existing)Object.assign(existing,safe); else if(turn.items.length<100)turn.items.push(safe);
        if(Date.now()-lastSave>=300 || !existing){this.save(task);lastSave=Date.now();}
      }});
      turn.answer=redact(String(result.text??'')).slice(0,100_000);
      if(!question)task.output=turn.answer;
      turn.modelId=typeof result.modelId==='string'?result.modelId:task.modelId;
      if(result.usage&&typeof result.usage==='object'){
        const {input,output,cacheRead,cacheWrite,totalTokens}=result.usage as TurnUsage;
        if([input,output,cacheRead,cacheWrite,totalTokens].every(n=>Number.isSafeInteger(n)&&n>=0))
          turn.usage={input,output,cacheRead,cacheWrite,totalTokens};
      }
      if(result.billing&&typeof result.billing==='object'){
        const {costUSD,source}=result.billing as TurnBilling;
        turn.billing=Number.isFinite(costUSD)&&Number(costUSD)>=0&&(source==='gateway'||source==='estimated') ? {source,costUSD} : {source:'unknown',costUSD:null};
      }
      this.signals.get(task.id)?.signal.throwIfAborted();
      if(result.aborted)throw new Error(abortMessage(result.abortReason));
      // Failed reads or searches are visible in the turn items; only an unrecovered write leaves the workspace in doubt.
      const lastEdit=role==='executor'&&Array.isArray(result.toolEvents)?result.toolEvents.filter(e=>e?.name==='apply_edit').at(-1):undefined;
      if(lastEdit?.ok===false)throw new Error('最后一次修改未能写入，请核对工作区状态后返工或重新验证');
      turn.status='done';
    } catch(error) { turn.status=this.signals.get(task.id)?.signal.aborted?'interrupted':'error'; throw error; }
    finally {
      turn.endedAt=new Date().toISOString();
      for(const item of turn.items)if(item.status==='active')item.status=turn.status==='done'?'done':'error';
      this.save(task);
    }
    this.update(task,'running','模型已返回',turn.modelId??role);
  }

  /** Persist terminal errors without presenting model output as a passing receipt. */
  private failure(task: Task, error: unknown): void {
    task.error = redact(error instanceof Error ? error.message : String(error)).slice(0,2000);
    this.update(task, 'attention', '需要处理', task.error);
  }

  /** Append an operator-visible checkpoint before publishing its new state. */
  private update(task: Task, stage: Stage, name: string, detail: string): void {
    task.stage = stage;
    task.steps.push({ name, detail: redact(detail), at: new Date().toISOString() });
    this.save(task);
  }

  /** Store all fields of one workbench checkpoint atomically. */
  private save(task: Task): void {
    task.updatedAt = new Date().toISOString();
    this.db.prepare('INSERT INTO board_jobs(id,updated_at,payload) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at,payload=excluded.payload')
      .run(task.id, task.updatedAt, JSON.stringify(task));
  }
}
