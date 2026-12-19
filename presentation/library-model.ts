// Local form boundaries mirror the coordinator. The host remains authoritative for every operation.
import type { Config, Job as StoredJob, Proposal } from '../src/plugins/job-coordinator.ts';
export type { Config, Proposal };
export type Profile=Config & {revision:number;deleted?:boolean};
export type Shot={id:string;prompt:string;seconds:number};
export type Base={id:string;shots:Shot[]};
export type Job=Omit<StoredJob,'input'|'project'|'requestId'> & {
  input?:{shots?:Shot[];baseJobId?:string;redoShotId?:string;scene?:string;code?:string;baseRevision?:number}
};
export type Artifact={id:string;jobId:string;plugin:Config['plugin'];format:'glb'|'png'|'mp4'|'stl'|'zip'|'json';
  bytes:number;sha256:string;created:number};
export type Snapshot={profiles:Profile[];jobs:Job[];artifacts:Artifact[];offline:boolean};
export const example='flange=box(40,20,4)|cut(cyl(5,10))';
const identifier=/^[A-Za-z0-9_-]{1,96}$/;
const encoder=new TextEncoder();

/** Guard untrusted remote errors separately from our own fixed validation hints. */
class FormError extends Error {}

/** Identify local validation failures without ever reflecting arbitrary service text. */
export function safeError(error:unknown) {
  if (error instanceof FormError) return error.message;
  switch ((error as {status?:number})?.status) {
    case 409: return '版本冲突或操作受限。请核对最新修订、预算和运行中的任务。';
    case 401: case 403: return '当前会话没有此操作的权限。';
    case 404: return '内容不可用，请刷新列表。';
    default: return '操作未能确认。请刷新状态后再决定是否重试。';
  }
}

/** Keep monetary values exact even near the maximum safe integer. */
export function money(value:number) {
  const digits=String(value).padStart(7,'0');
  return '$'+digits.slice(0,-6)+'.'+digits.slice(-6);
}

/** Require an exact integer before serializing number fields that can be cleared. */
function natural(n:number) { return Number.isSafeInteger(n)&&n>=0; }

/** Use an explicit allowlist so revision metadata and passwords can never join a config. */
export function configuration(draft:Config):Config {
  const {id,plugin,enabled,rate,limit}=draft;
  if(!identifier.test(id)||typeof enabled!=='boolean') throw new FormError('配置 ID 只允许字母、数字、下划线和短横线。');
  if(plugin==='sculta') return {id,plugin,enabled,rate:0,limit:0};
  const endpoint=draft.endpoint?.trim(), modelId=draft.modelId?.trim();
  if(plugin!=='orchestral'||!modelId||!/^[\w./:-]{1,200}$/.test(modelId)) throw new FormError('请填写有效的视频模型 ID。');
  if(!natural(rate)||!natural(limit)) throw new FormError('单价和预算须为非负整数，单位为微美元。');
  const invalid=new FormError('请使用 HTTPS 地址，不含账号、密码、查询参数、锚点或自定义端口。');
  if(!endpoint||!/^https:\/\/[^/]/i.test(endpoint)||/[\s?#\\]/.test(endpoint)||!URL.canParse(endpoint)) throw invalid;
  const u=new URL(endpoint);
  if(u.username||u.password||u.port) throw invalid;
  return {id,plugin,enabled,rate,limit,modelId,endpoint};
}

/** Validate UTF-8 bytes before sending a strictly local Pipe source as data. */
export function geometry(scene:string,baseRevision:number,code:string) {
  if(!identifier.test(scene)||!natural(baseRevision)) throw new FormError('请填写有效的场景 ID 和非负整数基础修订。');
  if(!code.trim()||encoder.encode(code).length>32768||/[\ud800-\udfff\0-\x08\x0b\x0c\x0e-\x1f]/u.test(code)
     ||/\b(?:load|import|units?|checkpoint|rollback|undo|reset)\b|\.blend|:\/\//i.test(code))
    throw new FormError('Pipe 限 32 KiB，不能导入文件、设置单位或控制场景历史。');
  return {scene,baseRevision,code};
}

/** Preserve exact prompts for the coordinator's digest comparison on shot reuse. */
export function media(rows:Shot[],base?:Base,redoShotId?:string) {
  const ids=new Set<string>();
  if(!rows.length||rows.length>12) throw new FormError('每次需要 1 至 12 个镜头。');
  const shots=rows.map(({id,prompt,seconds})=>{
    if(!identifier.test(id)||ids.has(id)) throw new FormError('请检查镜头 ID 的格式，且不可重复。');
    if(!prompt.trim()||encoder.encode(prompt).length>2000||!natural(seconds)||seconds<1||seconds>8)
      throw new FormError('每个镜头需 1 至 8 秒，描述不能为空且不超过 2000 字节。');
    ids.add(id);
    return {id,prompt,seconds};
  });
  if(shots.reduce((sum,row)=>sum+row.seconds,0)>24) throw new FormError('镜头总时长不能超过 24 秒。');
  if(!base&&!redoShotId) return {shots};
  if(!base||!identifier.test(base.id)||!redoShotId||!ids.has(redoShotId)||base.shots.length!==shots.length||
    base.shots.some(({id,prompt,seconds},i)=>shots[i].id!==id||(id!==redoShotId&&
      (prompt!==shots[i].prompt||seconds!==shots[i].seconds))))
    throw new FormError('只允许修改选中的镜头，其他镜头与顺序须保持原样。');
  return {shots,baseJobId:base.id,redoShotId};
}
