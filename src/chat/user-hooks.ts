// Manage trusted hook snapshots, execution and session-scoped operator receipts.
import {killProcessTree} from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/utils/shell.js';
import {fileURLToPath} from 'node:url';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, renameSync, writeFileSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { agentDeniedRoots, inWorkZone, pathKey, withProtectedFloor } from '../platform.ts';
import { minimalChildEnv } from './child-env.ts';
import { claimsCompletion, VERIFY_GATE_NOTICE_ID } from './verify-gate.ts';
import { canonicalFile } from '../security/policy.ts';
import type { JournalEvent } from './journal.ts';
import type { ChatStore, Turn } from './types.ts';
export const hookEvents = ['SessionStart','UserPromptSubmit','PreToolUse','PostToolUse','Stop','PreCompact','SessionEnd'] as const;
type EventName = typeof hookEvents[number];
type Builtin='completion-gate'|'verify-gate'|'ledger-gate';
type Hook = {enabled?:boolean; builtin?:Builtin; event:EventName; matcher:string; script:string; command:string; timeout:number; onFailure:'allow'|'block'};
export type HookConfig = {hooks: Partial<Record<EventName, {matcher?:string; hooks:(({type:'builtin';name:Builtin}|{type:'command';command:string}) & {enabled?:boolean;timeout?:number;onFailure?:'allow'|'block'})[]}[]>>};
type Approved = {config:HookConfig; hooks:Hook[]; digest:string};
export type HookRun = {id:string; turnId:string|null; event:EventName; matcher:string; command:string; exitCode:number|null; ms:number; decision:string; stdoutBytes:number};
const digest = (s:string) => createHash('sha256').update(s).digest('hex');
const key = (project:string) => 'chat:hooks:' + (project ? pathKey(project) : 'user');
function ensureRuns(store:ChatStore) {
  store.db.exec('CREATE TABLE IF NOT EXISTS hook_runs(sequence INTEGER PRIMARY KEY,id TEXT NOT NULL,turnId TEXT,event TEXT NOT NULL,matcher TEXT NOT NULL,command TEXT NOT NULL,exitCode INTEGER,ms INTEGER NOT NULL,decision TEXT NOT NULL,stdoutBytes INTEGER NOT NULL)');
}
function recentRuns(store:ChatStore) {
  ensureRuns(store);
  return store.db.prepare('SELECT id,turnId,event,matcher,command,exitCode,ms,decision,stdoutBytes FROM hook_runs ORDER BY sequence DESC LIMIT 50').all() as unknown as HookRun[];
}
function projectConfig(project:string):HookConfig {
  const file = join(project,'.zhiheng','hooks.json');
  if (!existsSync(file)) return {hooks:{}};
  if (statSync(file).size > 65536 || pathKey(realpathSync(file)) !== pathKey(resolve(realpathSync(project),'.zhiheng','hooks.json'))) throw Error('项目钩子配置过大或路径重定向');
  return JSON.parse(readFileSync(file,'utf8'));
}
/** Keep the process-wide diagnostic view internal to the host. */
export function hookSettings(store:ChatStore, project='', includeHistory=true) {
  const approved = store.getState<Approved>(key(project));
  const config = project ? projectConfig(project) : approved?.config ?? {hooks:{}};
  return {config, trusted: !!approved && approved.digest === digest(JSON.stringify(config)), recentRuns: includeHistory ? recentRuns(store) : [], events:hookEvents};
}

const visibleHooks = new Set<string>([...hookEvents, 'ToolLoop', 'NoProgress', 'Breaker', 'SubagentStop', 'destructive-operation-gate', 'compaction-guard']);
const visibleDecisions = new Set(['allow', 'block', 'error', 'timeout', 'pause', 'retry', 'ask', 'deny', 'preserve']);
type HookReceipt = { event: string; decision: string; ms?: number; builtin?: string };

/** Read only committed lines in the last 256 KiB. A partial line at either boundary is not evidence. */
function visitHookTail(runtime: string, conversationId: string, visit: (row: JournalEvent) => void) {
  const path = canonicalFile(runtime, 'chat-events.jsonl');
  if (!existsSync(path)) return;
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const offset = Math.max(0, size - 256 * 1024);
    const bytes = Buffer.alloc(size - offset);
    if (readSync(fd, bytes, 0, bytes.length, offset) !== bytes.length) throw Error('事件记录发生变化，请重试');
    let start = offset ? bytes.indexOf(10) + 1 : 0;
    let previous = offset ? null : 0;
    for (let end = bytes.indexOf(10, start); end >= 0; end = bytes.indexOf(10, start)) {
      const row: JournalEvent = JSON.parse(bytes.toString('utf8', start, end));
      start = end + 1;
      if (row.version !== 0 || !row.event_id || !Number.isSafeInteger(row.seq) || row.seq <= 0
          || (previous !== null && row.seq !== previous + 1)) throw Error('事件记录序列无效');
      previous = row.seq;
      if (row.visibility === 'session' && row.session_id === conversationId && row.type === 'hook_fired') visit(row);
    }
  } finally { closeSync(fd); }
}

/** Project only known outcomes for visible turns. Never forward command names, arguments or script output. */
export function hookActivity(runtime: string, store: ChatStore, conversationId: string, project: string) {
  const turns = store.db.prepare('SELECT id FROM turns WHERE conversation_id=? ORDER BY rowid DESC LIMIT 32').all(conversationId)
    .reverse().map(row => typeof row.id === 'string' ? store.getTurn(row.id) : null)
    .filter((t): t is Turn => !!t && !t.undone && !t.hidden && !t.withdrawnAt && t.conversationId === conversationId);
  const ids = new Set(turns.map(t => t.id));
  const recentRuns: HookReceipt[] = [];
  const lookup = store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='hook_runs'").get()
    ? store.db.prepare('SELECT command FROM hook_runs WHERE id=? AND turnId=? AND event=? LIMIT 1') : null;
  if (ids.size) visitHookTail(runtime, conversationId, row => {
    const { turnId, hook, outcome, ms, runId } = row.payload;
    if (typeof turnId !== 'string' || !ids.has(turnId) || typeof hook !== 'string' || !visibleHooks.has(hook)
        || typeof outcome !== 'string' || !visibleDecisions.has(outcome)) return;
    const receipt: HookReceipt = { event: hook, decision: outcome };
    if (typeof ms === 'number' && Number.isSafeInteger(ms) && ms >= 0) receipt.ms = ms;
    if (hook === 'Stop' && typeof runId === 'string') {
      const command = lookup?.get(runId, turnId, hook)?.command;
      if (typeof command === 'string' && /^builtin:(completion|ledger|verify)-gate$/.test(command)) receipt.builtin = command.slice(8);
    }
    recentRuns.unshift(receipt);
    if (recentRuns.length > 20) recentRuns.pop();
  });
  const blocks = turns.flatMap(t => t.blocks);
  const verifyNotice = blocks.some(b => b.kind === 'notice' && b.id === VERIFY_GATE_NOTICE_ID);
  const question = blocks.findLast(b => b.kind === 'question' && b.learning);
  const learning = question?.kind === 'question' ? question.cancelled || question.answer === null ? 'cancelled'
    : question.answer === undefined ? 'pending' : 'answered' : null;
  const state = turns.findLast(t => t.verification)?.verification?.state;
  const verification = state && ['passed', 'failed', 'unverified'].includes(state) ? state : null;
  return { recentRuns, verifyNotice, learning, verification, learningEnabled: store.getState<boolean>('chat:learning-project:' + pathKey(project)) !== false };
}

export function approveHooks(runtime:string,store:ChatStore,roots:readonly string[],config:HookConfig,project='',includeHistory=true) {
  if (project && JSON.stringify(config) !== JSON.stringify(projectConfig(project))) throw Error('项目配置已更改，请重新查看');
  if (!config?.hooks || typeof config.hooks !== 'object' || Array.isArray(config.hooks)) throw Error('需要 hooks 对象');
  const hooks:Hook[] = [];
  for (const [event,groups] of Object.entries(config.hooks)) {
    if (!hookEvents.includes(event as EventName) || !Array.isArray(groups)) throw Error('未知钩子事件或分组无效');
    for (const group of groups) {
      const matcher = group.matcher ?? '*';
      if (!/^(?:\*|[\w.-]+(?:\|[\w.-]+)*)$/.test(matcher) || !Array.isArray(group.hooks)) throw Error('匹配器使用工具名、| 或 *');
      for (const h of group.hooks) {
        if(hooks.length>=32) throw Error('钩子数量超过 32');
        const timeout = h.timeout ?? 30;
        if (!Number.isFinite(timeout) || timeout < 0.05 || timeout > 120 ||
            (h.enabled !== undefined && typeof h.enabled !== 'boolean') ||
            (h.onFailure !== undefined && !['allow','block'].includes(h.onFailure))) throw Error('钩子开关、超时或失败策略无效');
        if(h.type==='builtin') {
          if(event!=='Stop' || !['verify-gate','ledger-gate','completion-gate'].includes(h.name)) throw Error('未知内置 Stop 钩子');
          hooks.push({event,matcher,builtin:h.name,enabled:h.enabled,script:'',command:'builtin:'+h.name,timeout,onFailure:h.onFailure ?? 'block'});
          continue;
        }
        const command = /^node\s+(?:"([^"\r\n]+)"|([^\s"\x27]+))$/.exec(h.command);
        const path = command?.[1] ?? command?.[2];
        if (h.type !== 'command' || !path || !isAbsolute(path) || !/\.(?:mjs|cjs|js)$/i.test(path)) throw Error('命令格式为 node "绝对脚本路径.mjs"');
        const real = realpathSync(path);
        if (!inWorkZone(real,[...withProtectedFloor(roots),...agentDeniedRoots(runtime).write,fileURLToPath(new URL('../../',import.meta.url))]) || statSync(real).size > 65536) throw Error('脚本位于受保护目录或超过 64 KiB');
        hooks.push({event:event as EventName,matcher,enabled:h.enabled,script:readFileSync(real,'utf8'),command:h.command,timeout,onFailure:h.onFailure ?? 'allow'});
      }
    }
  }
  if (!project) {
    const dir=join(runtime,'chat'), file=join(dir,'hooks.json'), temp=file+'.'+randomUUID()+'.tmp';
    mkdirSync(dir,{recursive:true});writeFileSync(temp,JSON.stringify(config,null,2));renameSync(temp,file);
  }
  store.setState(key(project),{hooks,config,digest:digest(JSON.stringify(config))});
  return hookSettings(store,project,includeHistory);
}
type HookResult = {code:number|null; output:string; bytes:number; timeout:boolean};
const defaultCompletion: Hook = {builtin:'completion-gate', event:'Stop', matcher:'*', script:'', command:'builtin:completion-gate', timeout:30, onFailure:'block'};
export async function runHooks(store:ChatStore,event:EventName,input:{conversationId:string;turnId:string|null;project:string;tool?:string;args?:unknown;result?:unknown;prompt?:string},readOnly:boolean,onRun?:(run:HookRun)=>void, turn?:Turn, isChild=false) {
  let text = '', blocked = false;
  let blockedBy:string|undefined;
  let updatedInput:Record<string,unknown>|undefined;

  const user = store.getState<Approved>(key('')), local = store.getState<Approved>(key(input.project));
  let active = user?.hooks ?? [];
  if(input.project && local) {
    try {if(local.digest===digest(JSON.stringify(projectConfig(input.project)))) active=[...active,...local.hooks];}
    catch { /* A malformed or redirected project file invalidates its trust. */ }
  }
  if (event === 'Stop' && !active.some(h => h.builtin === 'completion-gate')) active = [...active, defaultCompletion];
  for (const h of active) {
    if (h.enabled === false) continue;
    if (h.builtin === 'completion-gate') {
      const lastText = turn?.blocks.findLast(b => b.kind === 'text');
      if (isChild || !lastText || !claimsCompletion(lastText.text,!!turn?.answers && Object.keys(turn.answers).length>=2)) continue;
    }
    if (readOnly && !h.builtin) continue;
    if (event !== h.event || !(h.matcher === '*' || h.matcher.split('|').includes(input.tool ?? ''))) continue;
    const start = Date.now();
    const result = await new Promise<HookResult>(done => {
      const argv = h.builtin ? [fileURLToPath(new URL('./user-hooks-worker.ts',import.meta.url))]
        : [`--input-type=${/\.cjs"?$/i.test(h.command)?'commonjs':'module'}`,'-e',h.script];
      const payload = h.builtin ? {builtin:h.builtin, database:store.db.location(), conversationId:input.conversationId,
        blocks:h.builtin !== 'ledger-gate' && turn && turn.id === input.turnId ? turn.blocks : []}
        : {event,...input,args:updatedInput ?? input.args};
      const stdin = JSON.stringify(payload);
      const child = spawn(process.execPath,argv,{cwd:input.project,env:minimalChildEnv({ELECTRON_RUN_AS_NODE:'1'}),stdio:['pipe','pipe','ignore'],windowsHide:true,detached:process.platform!=='win32'});
      let output = Buffer.alloc(0), bytes = 0, timedOut = false;
      const finish = (code:number|null, timeout=timedOut) => {clearTimeout(timer);clearTimeout(force);done({code,output:output.toString('utf8').trim(),bytes,timeout});};
      let force:ReturnType<typeof setTimeout>|undefined;
      const timer=setTimeout(()=>{
        timedOut=true;
        if(child.pid) killProcessTree(child.pid);
        child.stdout.destroy();
        force=setTimeout(()=>{child.kill('SIGKILL');finish(null,true);},2000);
      },(h.timeout || 30)*1000);
      child.stdout.on('data',(chunk:Buffer) => {bytes+=chunk.length;if(output.length<16384) output=Buffer.concat([output,chunk.subarray(0,16384-output.length)]);});
      child.on('error',()=>finish(null));child.on('close',code=>finish(code));
      child.stdin.on('error',()=>{});child.stdin.end(stdin);
    }).catch((error:Error):HookResult => ({code:null,output:error.message,bytes:0,timeout:false}));
    let parsed: {decision?:string;reason?:string;updatedInput?:Record<string,unknown>} = {};
    try { parsed = JSON.parse(result.output) ?? {}; } catch { /* plain text */ }
    blocked = result.timeout ? h.onFailure === 'block' : result.code === 2 || (result.code === 0 ? parsed.decision === 'block' : h.onFailure === 'block');
    if(event==='PreToolUse' && result.code===0 && !blocked && parsed.updatedInput!==undefined) {
      const next=parsed.updatedInput;
      if(next && typeof next==='object' && !Array.isArray(next) && !Object.keys(next).some(k=>['__proto__','constructor','prototype'].includes(k))) updatedInput=next;
      else {blocked=true;parsed.reason='钩子返回的工具参数无效';}
    }
    const decision = result.timeout ? 'timeout' : blocked ? 'block' : result.code === 0 ? 'allow' : 'error';
    const entry = {id:randomUUID(),turnId:input.turnId,event,command:h.command,matcher:h.matcher,exitCode:result.code,ms:Date.now()-start,decision,stdoutBytes:result.bytes};
    ensureRuns(store);
    store.db.prepare('INSERT INTO hook_runs(id,turnId,event,matcher,command,exitCode,ms,decision,stdoutBytes) VALUES(?,?,?,?,?,?,?,?,?)').run(entry.id,entry.turnId,event,h.matcher,h.command,result.code,entry.ms,decision,result.bytes);
    onRun?.(entry);
    const reason = typeof parsed.reason === 'string' ? parsed.reason : result.output;
    if (reason || blocked) text += (text?'\n':'') + (reason || `钩子 ${event} 已阻断 (${decision})`);
    if (blocked) { blockedBy=h.command; break; }
  }
  return {text,blocked,updatedInput,blockedBy};
}