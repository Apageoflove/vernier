import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { backoffMs } from './errors.ts';

/** Opaque, host-owned resource identifiers. Never infer billing relationships from model names. */
export type HealthBinding={quota:string;pool:string;credential:string;service:string};
type Scope=keyof HealthBinding;
const scopes:Scope[]=['quota','pool','credential','service'];
export type HealthEvent={kind:'success'|'cancel'} | (
  ( {kind:'quota';scope:'quota'|'pool'} | {kind:'auth';scope:'credential'} |
    {kind:'rate_limit'|'network'|'overloaded';scope:Scope} ) & {retryMs?:number}
);
type Row={key:string;generation:number;failures:number;cause:string|null;until:number|null;lease:string|null;expires:number};
type View={state:'ready'|'probe'|'busy'|'cooling'|'held'|'unbound';waitMs:number;cause?:string;scope?:Scope};
type Options={tenant:string;bind:(route:string)=>HealthBinding|undefined;clock?:()=>number;jitter?:()=>number;leaseMs?:number};
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const valid=(s:unknown)=>typeof s==='string'&&!!s.trim()&&s.length<=512&&s===s.trim();
export type RouteHealth=ReturnType<typeof routeHealth>;

/** The circuit owns neither retries nor money. Only an already-authorized request may take a probe. */
export function routeHealth(db:DatabaseSync,options:Options) {
  const {tenant,bind,clock=Date.now,jitter=Math.random,leaseMs=120000}=options;
  if(!valid(tenant)||!Number.isSafeInteger(leaseMs)||leaseMs<1000||leaseMs>3600000)throw Error('健康策略无效');
  db.exec(`CREATE TABLE IF NOT EXISTS route_health_v1(
    key TEXT PRIMARY KEY,generation INTEGER NOT NULL,failures INTEGER NOT NULL,cause TEXT,
    until INTEGER,lease TEXT,expires INTEGER NOT NULL)`);
  const read=db.prepare('SELECT * FROM route_health_v1 WHERE key=?');
  const save=db.prepare('INSERT OR REPLACE INTO route_health_v1 VALUES(?,?,?,?,?,?,?)');
  function write(row:Row) {
    save.run(row.key,row.generation,row.failures,row.cause,row.until,row.lease,row.expires);
  }
  function transaction<T>(fn:()=>T) {
    db.exec('BEGIN IMMEDIATE');
    try {const result=fn();db.exec('COMMIT');return result;}
    catch(error){db.exec('ROLLBACK');throw error;}
  }
  function keys(route:string){
    const resources=bind(route);
    if(!valid(route)||!resources||scopes.some(scope=>!valid(resources[scope])))return;
    return scopes.map(scope=>digest([tenant,scope,resources[scope]]));
  }
  function get(key:string):Row {
    return read.get(key) as Row|undefined ?? {key,generation:0,failures:0,cause:null,until:0,lease:null,expires:0};
  }
  function clear(row:Row){
    write({...row,generation:row.generation+1,failures:0,cause:null,until:0,lease:null,expires:0});
  }
  function inspect(rows:Row[],now:number):View {
    let result:View={state:'ready',waitMs:0};
    for(const [i,row] of rows.entries()){
      if(!row.cause)continue;
      const reason={scope:scopes[i],cause:row.cause};
      if(row.until===null)return {state:'held',waitMs:Infinity,...reason};
      const waitMs=Math.max(row.expires,row.until)-now;
      if(waitMs>result.waitMs)result={state:row.expires>now?'busy':'cooling',waitMs,...reason};
      else if(result.state==='ready')result={state:'probe',waitMs:0,...reason};
    }
    return result;
  }
  function peek(route:string):View {
    const ids=keys(route);
    return ids?inspect(ids.map(get),clock()):{state:'unbound',waitMs:Infinity};
  }
  function available(route:string) {
    const {state}=peek(route);
    return state==='ready'||state==='probe';
  }
  function fingerprint(route:string) {
    const ids=keys(route);
    if(!ids)throw Error('缺少可信的额度与服务范围');
    return digest(ids);
  }
  function begin(route:string,expected?:string) {
    const ids=keys(route);
    if(!ids||expected!==undefined&&digest(ids)!==expected)throw Error('额度或服务范围未确认');
    const lease=randomUUID();
    const start=transaction(()=>{
      const now=clock(),rows=ids.map(get);
      const {state}=inspect(rows,now);
      if(state!=='ready'&&state!=='probe')throw Error('服务已暂停，等待额度或健康状态恢复');
      for(const row of rows)if(row.cause)write({...row,lease,expires:now+leaseMs});
      return rows;
    });
    let done=false;
    function finish(event:HealthEvent){
      if(done)return;
      transaction(()=>{
        const now=clock();
        for(const [i,prior] of start.entries()){
          const row=get(prior.key);
          // A late success must never clear a subsequent failure or somebody else's probe.
          if(row.generation!==prior.generation||prior.cause&&row.lease!==lease)continue;
          if('scope' in event&&scopes[i]===event.scope){
            const hard=event.kind==='quota'||event.kind==='auth';
            const failures=Math.min(32,row.failures+1);
            const delay=event.retryMs;
            const floor=Math.ceil(backoffMs(failures,1000)*(0.5+0.5*jitter()));
            const until=hard&&delay===undefined?null:now+Math.max(floor,delay??0);
            // An epoch ends on verified recovery, not on the first failure. Combine concurrent
            // reports monotonically so a quick throttle cannot conceal a later account denial.
            if(row.until===null)continue;
            const keep=row.lease!==null&&row.lease!==lease;
            const cause=!hard&&(row.cause==='auth'||row.cause==='quota')?row.cause:event.kind;
            write({...row,failures,cause,lease:keep?row.lease:null,expires:keep?row.expires:0,
              until:until!==null&&Number.isSafeInteger(until)&&until>now?Math.max(row.until,until):null});
          }else if(prior.cause){
            if(event.kind==='success'&&row.expires>now&&row.failures===prior.failures&&
              row.until!==null&&row.until<=now)clear(row);
            else write({...row,lease:null,expires:0});
          }
        }
      });
      done=true;
    }
    return {finish};
  }
  // Only the trusted host can confirm a top-up, credential change or restoration.
  function reset(route:string,scope:Scope) {
    const key=keys(route)?.[scopes.indexOf(scope)];
    if(!key)throw Error('无法确认恢复范围');
    transaction(()=>clear(get(key)));
  }
  return {peek,available,begin,reset,fingerprint};
}
