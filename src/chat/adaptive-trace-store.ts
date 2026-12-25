import {landmarkModel,measurePrefix} from './adaptive-prefix.ts';
import {createHash} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {StepUsage,TurnBlock} from './types.ts';
import type {Tariff} from './adaptive-cost.ts';
import {sketch} from './adaptive-evidence.ts';
import {checkpoint,predict,remainingUsage,toolState,type Checkpoint,type Failure,type Observation} from './adaptive-trajectory.ts';

type Scope={service:string;domain:string;role:string;text:string;task:string;blocks:readonly TurnBlock[]};
type Finish=Scope&{steps:readonly StepUsage[];requests:number;model:string;served:string;
  verdict:'pass'|'fail';failure?:Failure};
type Sample=Observation&{vector?:readonly number[]};
export type Mark=Readonly<{vector:readonly number[];point:Checkpoint;consumed:number;prefix:string;key:string}>;
const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const prefix=(blocks:readonly TurnBlock[],n:number)=>hash(blocks.filter(b=>b.kind==='tool')
  .slice(0,n).map(b=>[b.id,b.status,b.args,b.result]));

/** Host-created, project-scoped. Raw instructions, tool args and outputs never enter SQLite.
 * An in-memory mark cannot be reconstructed from a final answer or an interrupted run. */
export function traceStore(db:DatabaseSync,scope:string,now=Date.now){
  if(!scope.trim())throw Error('缺少项目范围');
  const tenant=hash(scope),issued=new WeakSet<Mark>();
  const group=(s:Scope)=>hash([tenant,s.service,s.domain,s.role]);
  const key=(s:Scope)=>hash([group(s),s.text,s.task]);
  db.exec(`CREATE TABLE IF NOT EXISTS route_landmarks_v1(
    cohort TEXT NOT NULL,ticket TEXT NOT NULL,landmark INTEGER NOT NULL,
    family TEXT NOT NULL,stamp INTEGER NOT NULL,data TEXT NOT NULL,
    PRIMARY KEY(cohort,ticket,landmark));
    CREATE INDEX IF NOT EXISTS route_landmarks_recent ON route_landmarks_v1(cohort,landmark,stamp DESC)`);
  const select=db.prepare(`SELECT data FROM route_landmarks_v1 WHERE cohort=? AND landmark=? AND
    stamp BETWEEN ? AND ? AND family<>? ORDER BY stamp DESC,rowid DESC LIMIT 512`);
  const insert=db.prepare('INSERT INTO route_landmarks_v1 VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING');
  return {
    inspect(s:Scope&{consumed:number;tariff?:Tariff|null}){
      const point=checkpoint(s.blocks);
      if(!point||![s.text,s.service,s.domain,s.role,s.task].every(x=>x?.trim())||
        !Number.isSafeInteger(s.consumed)||s.consumed<1)return null;
      const family=sketch(s.text,tenant).family,t=now();
      const rows=select.all(group(s),point.after,t-30*86400000,t,family)
        .map(r=>JSON.parse(String(r.data)) as Sample);
      const vector=measurePrefix(s.text,s.blocks);
      if(!vector)return null;
      const structural=landmarkModel({family,after:point.after,vector},
        rows.flatMap(r=>r.vector?[{family:r.family,after:r.after,vector:r.vector,
          failure:r.failure!==null,tools:r.tools}]:[]));
      const mark=Object.freeze({vector:Object.freeze(vector),point:Object.freeze(point),consumed:s.consumed,
        key:key(s),prefix:prefix(s.blocks,point.after)});
      issued.add(mark);
      return {mark,estimate:{...predict(point,family,rows,s.tariff),structural}};
    },
    finish(mark:Mark,end:Finish){
      const state=toolState(end.blocks);
      if(!issued.has(mark)||!state||key(end)!==mark.key||state.tools<mark.point.after||
        prefix(end.blocks,mark.point.after)!==mark.prefix||!['fail','pass'].includes(end.verdict)||
        !end.served||!end.model||end.steps.length!==end.requests||end.requests<=mark.consumed||
        new Set(end.steps.map(s=>s.id)).size!==end.requests||end.steps.some(s=>!s.id||s.stage!=='main'||
          s.turnId!==end.task||s.modelId!==end.model||s.responseModel!==end.served))return false;
      const observation:Sample={...mark.point,vector:mark.vector,family:sketch(end.text,tenant).family,
        failure:end.verdict==='pass'?null:end.failure??'unclassified',
        tools:state.tools-mark.point.after,calls:end.requests-mark.consumed,usage:remainingUsage(end.steps,mark.consumed)};
      predict(mark.point,'validate',[observation]);
      const changed=insert.run(group(end),hash([tenant,end.task]),mark.point.after,
        observation.family,now(),JSON.stringify(observation)).changes;
      issued.delete(mark);
      return changed===1;
    }
  };
}
