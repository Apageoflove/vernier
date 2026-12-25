import { randomUUID, createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';

export type Capacity={
  slots:number;mainSlots:number;perUser:number;perProject:number;waitMs:number;
  perMinute:{requests:number;tokens:number;microUSD:number};
};
type Job={user:string;project:string;stage:'main'|'child'|'review';tokens:number;microUSD:number};
type Row=Job&{ticket:string;queued:number;started:number|null};
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const nat=(n:number)=>Number.isSafeInteger(n)&&n>=0;

/** A trusted host may share a separate SQLite connection across projects and processes.
 * The per-minute ceilings are admission rates. They never replace the per-grant money ledger. */
export function capacity(db:DatabaseSync,org:string,config:Capacity,clock=Date.now){
  const {slots,mainSlots,perUser,perProject,waitMs,perMinute:rate}=structuredClone(config);
  const limits=[slots,mainSlots,perUser,perProject,waitMs,rate.requests,rate.tokens,rate.microUSD];
  if(!org.trim()||!limits.every(nat)||!slots||!mainSlots||mainSlots>slots||!perUser||!perProject||
    !rate.requests||!rate.tokens||!waitMs||waitMs>60000)throw Error('无效调度额度');
  const key=digest(org),policy=digest(limits);
  db.exec(`CREATE TABLE IF NOT EXISTS route_capacity_v1(org TEXT PRIMARY KEY,policy TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS route_jobs_v1(org TEXT NOT NULL,ticket TEXT PRIMARY KEY,user TEXT NOT NULL,
    project TEXT NOT NULL,stage TEXT NOT NULL,tokens INTEGER NOT NULL,microUSD INTEGER NOT NULL,
    queued INTEGER NOT NULL, started INTEGER, finished INTEGER);
    CREATE INDEX IF NOT EXISTS route_active_v1 ON route_jobs_v1(org,finished,started);
    CREATE INDEX IF NOT EXISTS route_meter_v1 ON route_jobs_v1(org,started);`);
  db.prepare('INSERT OR IGNORE INTO route_capacity_v1 VALUES(?,?)').run(key,policy);
  if(db.prepare('SELECT policy FROM route_capacity_v1 WHERE org=?').get(key)?.policy!==policy)
    throw Error('同一组织的限额不一致');
  const finish=db.prepare('UPDATE route_jobs_v1 SET finished=? WHERE org=? AND ticket=? AND finished IS NULL');
  function enqueue(job:Job){
    if(!job.user.trim()||!job.project.trim()||!['main','child','review'].includes(job.stage)||
      !nat(job.tokens)||!job.tokens||!nat(job.microUSD)||job.tokens>rate.tokens||job.microUSD>rate.microUSD)
      throw Error('请求超出组织额度');
    const ticket=randomUUID(),at=clock();
    db.prepare('INSERT INTO route_jobs_v1 VALUES(?,?,?,?,?,?,?,?,NULL,NULL)').run(
      key,ticket,digest(job.user),digest(job.project),job.stage,job.tokens,job.microUSD,at);
    return {ticket,at};
  }
  // Expired waiters never run. In-flight work stays occupied until the stream settles or a host
  // explicitly reconciles an abandoned ticket. Time passing alone cannot prove an effect ended.
  // Most waiters do not qualify. Keep them off the SQLite writer lock until a
  // read-only pass predicts admission, then repeat the entire decision under the lock.
  function next(ticket:string,now:number){
      const rows=db.prepare(`SELECT * FROM route_jobs_v1 WHERE org=? AND finished IS NULL
        AND (started IS NOT NULL OR queued>?) ORDER BY queued,rowid`).all(key,now-waitMs) as unknown as Row[];
      const busy=rows.filter(r=>r.started!==null);
      const meter=db.prepare(`SELECT count(*) AS n,coalesce(sum(tokens),0) AS tokens,
        coalesce(sum(microUSD),0) AS cost FROM route_jobs_v1 WHERE org=? AND started>?`).get(key,now-60000)!;
      const used=(r:Row,field:'user'|'project')=>busy.filter(a=>a[field]===r[field]).length;
      const eligible=rows.filter(r=>r.started===null&&busy.length<slots&&
        (r.stage==='main'||busy.filter(a=>a.stage!=='main').length<slots-mainSlots)&&
        used(r,'user')<perUser&&used(r,'project')<perProject&&Number(meter.n)<rate.requests&&
        r.tokens<=rate.tokens-Number(meter.tokens)&&r.microUSD<=rate.microUSD-Number(meter.cost));
      // Main has reserved capacity. Age eventually outranks a fresh primary on shared slots.
      const priority=(r:Row)=>Math.floor((now-r.queued)/Math.max(1,waitMs/4))+
        Number(r.stage==='main')-Math.max(used(r,'user')/perUser,used(r,'project')/perProject);
      eligible.sort((a,b)=>priority(b)-priority(a));
      return eligible[0]?.ticket===ticket;
  }
  const busyError=(err:unknown)=>((err as {errcode?:number})?.errcode??0)%256===5;
  function poll(ticket:string){
    try{
      if(!next(ticket,clock()))return false;
      db.exec('BEGIN IMMEDIATE');
    }catch(err){
      if(busyError(err))return false;
      throw err;
    }
    try{
      const now=clock();
      const ok=next(ticket,now);
      if(ok)db.prepare('UPDATE route_jobs_v1 SET started=? WHERE ticket=? AND org=?').run(now,ticket,key);
      db.exec('COMMIT');
      return ok;
    }catch(err){db.exec('ROLLBACK');throw err;}
  }
  function release(ticket:string){return finish.run(clock(),key,ticket).changes===1;}
  async function acquire(job:Job,signal?:AbortSignal){
    signal?.throwIfAborted();
    const deadline=performance.now()+waitMs;
    let queued:ReturnType<typeof enqueue>|undefined;
    try{
      while(performance.now()<deadline){
        signal?.throwIfAborted();
        if(!queued){
          try{queued=enqueue(job);}catch(err){if(!busyError(err))throw err;}
        }
        if(queued&&poll(queued.ticket)){
          const ticket=queued.ticket;
          if(performance.now()>=deadline)break;
          return ()=>release(ticket);
        }
        // Independent clients must not wake and race for the writer lock in lockstep.
        await sleep(Math.min(10+Math.random()*15,deadline-performance.now()),undefined,{signal});
      }
      throw Error('组织队列等待超时，未派发');
    }catch(e){if(queued)release(queued.ticket);throw e;}
  }
  return {acquire,enqueue,poll,release};
}
export type Admission={gate:ReturnType<typeof capacity>;user:string;project:string};
