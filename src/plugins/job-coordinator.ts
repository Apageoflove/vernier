/** One private SQLite writer per local service. No worker owns an approval or a billing transition. */
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export type Scope={project:string;conversationId:string};
export type Plugin='sculta'|'orchestral';
export type Config={id:string;plugin:Plugin;enabled:boolean;rate:number;limit:number;modelId?:string;endpoint?:string};
export type Proposal={profile:string;requestId:string;input:Record<string,unknown>};
type Terminal='failed'|'succeeded'|'cancelled'|'reconciliation_required'|'interrupted'|'reconciled';
export type Job=Scope & Proposal & {id:string;plugin:Plugin;profileRevision:number;revision:number;created:number;updated:number;
  state:Terminal|'awaiting_approval'|'running'|'cancelling';cost:number;spent:number|null;artifacts:string[];phase:string;completed:number;total:number;attempt:number;submitted?:boolean};
export type PublicJob=Omit<Job,'input'|'project'|'requestId'>;
type Profile=Config & {revision:number;deleted:boolean};

const validId=(id:unknown):id is string=>typeof id==='string' && /^[a-zA-Z0-9_-]{1,96}$/u.test(id);
const money=(v:unknown):v is number=>Number.isSafeInteger(v) && Number(v)>=0;
const keys=(obj:object,names:string[])=>Object.keys(obj).every(k=>names.includes(k));
const invalid=(code:string):never=>{throw Object.assign(Error(code),{status:409});};

/** Reject implicit model changes and path-bearing worker options. */
function validate(c:Config) {
  if(!validId(c?.id) || !keys(c,['id','plugin','enabled','rate','limit','modelId','endpoint']) ||
    !money(c.limit)||!money(c.rate)||typeof c.enabled!=='boolean') invalid('配置不合法');
  if(c.plugin==='sculta'){
    if(c.endpoint!==undefined || c.modelId!==undefined || c.rate || c.limit) invalid('本地建模不接受外部服务参数');
  } else {
    if(c.plugin!=='orchestral'||!c.modelId || !/^[\w./:-]{1,200}$/u.test(c.modelId) || !c.endpoint) return invalid('缺少视频模型或服务');
    const u=new URL(c.endpoint);
    if(u.protocol!=='https:' || u.username || u.password || u.search || u.hash || u.port) invalid('不受信的服务地址');
  }
}

/** Quote in integer microdollars. A redo may spend only for the selected shot. */
function quote(c:Config,input:Record<string,unknown>) {
  if(!input || typeof input!=='object' || Array.isArray(input)) return invalid('缺少输入');
  if(c.plugin==='sculta'){
    if(!keys(input,['code','scene','baseRevision'])||typeof input.code!=='string'||!input.code.trim()||Buffer.byteLength(input.code)>32768 ||
       (input.scene!==undefined&&!validId(input.scene)) || (input.baseRevision!==undefined&&!money(input.baseRevision))) invalid('场景输入不合法');
    return 0;
  }
  const shots=input.shots;
  if(!keys(input,['shots','baseJobId','redoShotId']) || !Array.isArray(shots)||!shots.length||shots.length>12) return invalid('镜头数量不合法');
  const ids=new Set<string>();
  let seconds=0,cost=0;
  for(const s of shots){
    if(!s||!validId(s.id)||!keys(s,['id','prompt','seconds'])||ids.has(s.id)||typeof s.prompt!=='string'||!s.prompt.trim()||
      Buffer.byteLength(s.prompt)>2000||!Number.isInteger(s.seconds)||s.seconds<1||s.seconds>8) invalid('镜头参数不合法');
    ids.add(s.id); seconds+=s.seconds;
    if(input.redoShotId===undefined||s.id===input.redoShotId) cost+=s.seconds*c.rate;
  }
  if (seconds>24 || !money(cost) || ((input.baseJobId!==undefined || input.redoShotId!==undefined) &&
    (!validId(input.baseJobId)||!validId(input.redoShotId)||!ids.has(input.redoShotId)))) invalid('片长或重做参数不合法');
  return cost;
}

/** Strip potentially sensitive input material from all asynchronous events. */
export function jobSummary(j:Job):PublicJob {
  const {input,project,requestId,...rest}=j;
  return rest;
}

/** Initialize only on the first explicit service operation, after the host has acquired its instance lock. */
export function createJobCoordinator(db:DatabaseSync,emit:(event:PublicJob)=>void) {
  db.exec('CREATE TABLE IF NOT EXISTS profiles(p TEXT,id TEXT,doc TEXT NOT NULL,PRIMARY KEY(p,id));'+
    'CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,p TEXT,c TEXT,k TEXT,digest TEXT,doc TEXT NOT NULL,UNIQUE(p,c,k));'+
    'CREATE INDEX IF NOT EXISTS byProject ON jobs(p,c);CREATE TABLE IF NOT EXISTS outbox(n INTEGER PRIMARY KEY,doc TEXT NOT NULL)');
  /** Replay is at least once. Consumers compare job id and revision. */
  function flush(){
    for(const row of db.prepare('SELECT * FROM outbox ORDER BY n LIMIT 256').all()){
      try {emit(JSON.parse(String(row.doc)));db.prepare('DELETE FROM outbox WHERE n=?').run(row.n!);}
      catch {break;}
    }
  }
  /** A reservation and its durable event become visible together. */
  function write<T>(fn:()=>T):T {
    db.exec('BEGIN IMMEDIATE');
    let value:T;
    try { value=fn();db.exec('COMMIT'); } catch(err) {db.exec('ROLLBACK');throw err;}
    flush();return value;
  }
  function profile(s:Scope,id:string):Profile|undefined {
    const row=db.prepare('SELECT doc FROM profiles WHERE p=? AND id=?').get(s.project,id);
    return row?JSON.parse(String(row.doc)):undefined;
  }
  function profiles(s:Scope):Profile[]{
    return db.prepare('SELECT doc FROM profiles WHERE p=?').all(s.project).map(x=>JSON.parse(String(x.doc))).filter(p=>!p.deleted);
  }
  function configure(s:Scope,c:Config,revision:number,deleted=false) {
    validate(c);
    return write(()=>{
      const old=profile(s,c.id);
      if((old?.revision??0)!==revision || (old && c.plugin!==old.plugin)) return invalid('配置版本冲突');
      const active=db.prepare("SELECT id FROM jobs WHERE p=? AND json_extract(doc,'$.profile')=? AND json_extract(doc,'$.state') IN ('running','cancelling','reconciliation_required') LIMIT 1").get(s.project,c.id);
      if(active) return invalid('存在运行中或待对账任务');
      const row={...c,revision:revision+1,deleted};
      db.prepare('INSERT OR REPLACE INTO profiles VALUES(?,?,?)').run(s.project,c.id,JSON.stringify(row));
      return row;
    });
  }
  function remove(s:Scope,id:string,revision:number) {
    const old=profile(s,id);
    if(!old || old.deleted) return invalid('配置不存在');
    const {revision:_r,deleted:_d,...c}=old;
    return configure(s,{...c,enabled:false},revision,true);
  }
  function get(s:Scope,id:string):Job{
    const row=db.prepare('SELECT doc FROM jobs WHERE id=? AND p=? AND c=?').get(id,s.project,s.conversationId);
    if(!row) return invalid('未找到该会话的任务');
    return JSON.parse(String(row.doc));
  }
  function list(s:Scope):Job[]{
    return db.prepare('SELECT doc FROM jobs WHERE p=? AND c=? ORDER BY rowid DESC LIMIT 100').all(s.project,s.conversationId).map(x=>JSON.parse(String(x.doc)));
  }
  function record(job:Job,patch:Partial<Job>){
    const updated={...job,...patch,updated:Date.now(),revision:job.revision+1};
    const result=db.prepare("UPDATE jobs SET doc=? WHERE id=? AND json_extract(doc,'$.revision')=?").run(JSON.stringify(updated),job.id,job.revision);
    if(!result.changes) return invalid('任务版本冲突');
    db.prepare('INSERT INTO outbox(doc) VALUES(?)').run(JSON.stringify(jobSummary(updated)));
    return updated;
  }
  function propose(s:Scope,request:Proposal) {
    if(!validId(request?.requestId)||!validId(request.profile)||!keys(request,['requestId','profile','input'])) return invalid('请求编号无效');
    const {requestId,profile:id,input}=request;
    const digest=createHash('sha256').update(JSON.stringify([id,input])).digest('hex');
    return write(()=>{
      const existing=db.prepare('SELECT id,digest FROM jobs WHERE p=? AND c=? AND k=?').get(s.project,s.conversationId,requestId);
      if(existing) return existing.digest===digest ? get(s,String(existing.id)) : invalid('重复编号对应不同的输入');
      const c=profile(s,id);
      if(!c?.enabled || c.deleted) return invalid('插件未启用');
      const cost=quote(c,input);
      if(input.baseJobId && get(s,String(input.baseJobId)).state!=='succeeded') return invalid('基础任务未完成');
      const job:Job={...s,...request,id:randomUUID(),plugin:c.plugin,profileRevision:c.revision,revision:0,created:Date.now(),updated:0,
        state:'awaiting_approval',cost,spent:null,artifacts:[],phase:'review',completed:0,total:0,attempt:0};
      db.prepare('INSERT INTO jobs VALUES(?,?,?,?,?,?)').run(job.id,s.project,s.conversationId,requestId,digest,JSON.stringify(job));
      return record(job,{});
    });
  }
  function approve(s:Scope,id:string,rev:number,approved:number,trackSubmission=false){
    return write(()=>{
      const j=get(s,id),c=profile(s,j.profile);
      if(j.revision!==rev || !['awaiting_approval','failed','interrupted'].includes(j.state)||!c?.enabled||c.deleted||c.revision!==j.profileRevision||
        approved!==j.cost||quote(c,j.input)!==approved) return invalid('请求已过期或授权金额不符');
      const rows=db.prepare("SELECT doc FROM jobs WHERE p=? AND json_extract(doc,'$.profile')=?").all(s.project,c.id);
      let remaining=BigInt(c.limit);
      for(const row of rows){
        const other:Job=JSON.parse(String(row.doc));
        if(other.state!=='awaiting_approval') remaining-=BigInt(other.spent??other.cost);
      }
      if(BigInt(j.cost)>remaining) return invalid('项目配置的硬预算不足');
      return record(j,{state:'running',phase:'starting',attempt:j.attempt+1,spent:null,submitted:trackSubmission?false:undefined});
    });
  }
  /** Persist the external side-effect boundary before the first paid request leaves the host. */
  function submitting(s:Scope,id:string) {
    return write(()=>{
      const j=get(s,id);
      if(j.state!=='running'||j.plugin!=='orchestral')return invalid('任务已取消或已结束');
      return j.submitted===true?j:record(j,{submitted:true});
    });
  }
  function progress(s:Scope,id:string,phase:string,completed:number,total:number) {
    return write(()=>{
      const j=get(s,id);
      if(j.state!=='running'||!validId(phase)||!money(completed)||!money(total)||completed>total) return invalid('阶段无效');
      return record(j,{phase,completed,total});
    });
  }
  function cancel(s:Scope,id:string,rev:number){
    return write(()=>{
      const j=get(s,id);
      if(j.revision!==rev||!['awaiting_approval','running'].includes(j.state)) return invalid('取消版本冲突');
      return record(j,j.state==='running'?{state:'cancelling'}:{state:'cancelled',spent:0});
    });
  }
  function finish(s:Scope,id:string,state:Terminal,spent:number|null,artifacts:string[]){
    return write(()=>{
      const j=get(s,id);
      if(j.state===state && spent===j.spent && JSON.stringify(j.artifacts)===JSON.stringify(artifacts)) return j;
      if(!['running','cancelling'].includes(j.state) || (spent===null ? state!=='reconciliation_required' : !money(spent)||spent>j.cost) ||
        (state==='failed' && spent!==0) || !artifacts.every(validId)) return invalid('结算冲突');
      return record(j,{state,spent,artifacts,phase:state});
    });
  }
  write(()=>{
    for(const row of db.prepare("SELECT doc FROM jobs WHERE json_extract(doc,'$.state') IN ('running','cancelling')").all()){
      const job:Job=JSON.parse(String(row.doc));
      record(job,job.plugin==='orchestral'&&job.submitted!==false?{state:'reconciliation_required',phase:'interrupted'}:{state:'interrupted',spent:0,phase:'interrupted'});
    }
  });
  /** Only a host-confirmed vendor receipt releases an ambiguous hold. Never resubmit this job. */
  function reconcile(s:Scope,id:string,revision:number,spent:number){
    return write(()=>{
      const j=get(s,id);
      if(j.revision!==revision||j.state!=='reconciliation_required'||!money(spent)||spent>j.cost) return invalid('对账凭据或版本无效');
      return record(j,{state:j.artifacts.length?'succeeded':'reconciled',spent,phase:'reconciled'});
    });
  }
  return {configure,profiles,remove,propose,get,list,approve,submitting,progress,cancel,finish,reconcile,flush};
}
