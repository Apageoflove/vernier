/** One local engine per host. The pipe is private and carries no model credentials. */
import {spawn} from 'node:child_process';
import {readdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {minimalChildEnv} from './child-env.ts';
import {kernelFor} from './native-kernel.ts';

const binary = fileURLToPath(new URL('../../rust/target/release/vernier-engine' +
  (process.platform === 'win32' ? '.exe' : ''),import.meta.url));
const maxFrame = 2*1024*1024;
let live: ReturnType<typeof connect> | undefined;
type Job = {resolve:(value:unknown)=>void; reject:(error:Error)=>void; timer:NodeJS.Timeout};
type Request = {op:'health'} | {op:'scan';directory:string} | {op:'project';width:number;bits:number[]}
  | {op:'compact';header:string;budget:number;turns:string[]};

function connect() {
  const child = spawn(binary,['--stdio'],{env:minimalChildEnv(),windowsHide:true,stdio:['pipe','pipe','ignore']});
  const pending = new Map<number,Job>();
  let sequence=0;
  let buffer='';
  let stopped=false;
  let idle: NodeJS.Timeout | undefined;
  function stop(reason:Error) {
    if (stopped) return;
    stopped=true;
    if (live===connection) live=undefined;
    clearTimeout(idle);
    for (const job of pending.values()) {
      clearTimeout(job.timer);
      job.reject(reason);
    }
    pending.clear();
    child.stdin.end();
    if (child.exitCode === null && child.signalCode===null) child.kill();
  }
  const connection = {request,stop};
  child.once('error',stop);
  child.stdin.on('error',stop);
  child.stdout.on('error',stop);
  child.once('close',()=>stop(Error('Rust 后端已退出')));
  child.stdout.setEncoding('utf8');
  child.stdout.on('data',(chunk:string)=>{
    buffer+=chunk;
    while (!stopped) {
      const end=buffer.indexOf('\n');
      if (end<0) {
        if (buffer.length>16*1024*1024) stop(Error('Rust 响应超限'));
        return;
      }
      try {
        const reply=JSON.parse(buffer.slice(0,end));
        buffer=buffer.slice(end+1);
        const job=pending.get(reply.id);
        if (!job || !Object.hasOwn(reply,'result') && typeof reply.error!=='string') throw Error();
        clearTimeout(job.timer);
        pending.delete(reply.id);
        if (reply.error) job.reject(Error('Rust 任务失败 ' + reply.error));
        else job.resolve(reply.result);
        if (!pending.size) {
          // Release handles between bursts. EOF drains the queue without killing a running job.
          idle=setTimeout(()=>{
            if (live===connection) live=undefined;
            child.stdin.end();
          },1000);
        }
      } catch {
        stop(Error('Rust 后端协议不匹配'));
        return;
      }
    }
  });
  function request(payload:Request):Promise<unknown> {
    if (pending.size>=64) return Promise.reject(Error('Rust 任务队列已满'));
    const id=++sequence;
    const frame=JSON.stringify({...payload,id})+'\n';
    if (Buffer.byteLength(frame)>maxFrame) return Promise.reject(Error('Rust 请求超限'));
    clearTimeout(idle);
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>stop(Error('Rust 任务超时')),15000);
      pending.set(id,{resolve,reject,timer});
      child.stdin.write(frame);
    });
  }
  return connection;
}

export async function engineRequest(payload:Request):Promise<unknown> {
  if (!kernelFor('scan')) throw Error('独立 Rust 服务未启用');
  if (Buffer.byteLength(JSON.stringify(payload))>maxFrame-32) throw Error('Rust 请求超限');
  return (live??=connect()).request(payload);
}

/** Project large ingestion batches outside the event loop and before opening SQLite's write transaction. */
export async function parallelKeys(vectors: readonly Float32Array[]): Promise<number[][] | undefined> {
  const width=vectors[0]?.length ?? 0;
  if (!kernelFor('scan') || !kernelFor('index') || vectors.length<16 || width>4096) return;
  if (!width || vectors.length>128 || vectors.some(vector=>vector.length!==width)) throw Error('Invalid projection shape');
  const jobs: Promise<number[][]>[]=[];
  for (let start=0;start<vectors.length;start+=32) {
    const batch=vectors.slice(start,start+32);
    const bits = new Uint32Array(batch.length*width);
    for (const [position,vector] of batch.entries()) {
      bits.set(new Uint32Array(vector.buffer,vector.byteOffset,vector.length),position*width);
    }
    const task = engineRequest({op:'project',width,bits:Array.from(bits)}).then(rows=>{
      if (!Array.isArray(rows) || rows.length!==batch.length || rows.some(row => !Array.isArray(row) ||
          row.length!==18 || row.some(key=>!Number.isInteger(key)||key<0||key>=1024))) throw Error('Invalid projection response');
      return rows.map(row=>[row[0],row[3],row[6],row[9],row[12],row[15]]);
    });
    jobs.push(task);
  }
  return (await Promise.all(jobs)).flat();
}

/** Authorization, workspace containment, and locale ordering remain with each caller. */
export async function physicalEntries(directory:string) {
  if (!kernelFor('scan')) return readdir(directory,{withFileTypes:true});
  const result=await engineRequest({op:'scan',directory});
  if (!Array.isArray(result)) throw Error('Rust 目录响应无效');
  return result.map(pair=>{
    if (!Array.isArray(pair) || pair.length!==2 || typeof pair[0]!=='string' || typeof pair[1]!=='boolean'
      || !pair[0] || pair[0]==='.' || pair[0]==='..' || /[\/\0]/.test(pair[0]) ||
        (process.platform==='win32' && /[\\:]/.test(pair[0]))) throw Error('Rust 目录项无效');
    const [name,folder]=pair as [string,boolean];
    return {name,isFile:()=>!folder,isDirectory:()=>folder,isSymbolicLink:()=>false};
  });
}
