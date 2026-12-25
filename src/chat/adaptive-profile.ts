import {sketch,transferEvidence,type FamilyEvidence} from './adaptive-evidence.ts';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ModelInfo } from './types.ts';

export type Sample = {
  task:string; text?:string; service:string; domain:string; role:string;
  verdict:'pass'|'fail'|'outage'; reworked:boolean; severe:boolean;
};
export type Profile = ReturnType<typeof summarize>&{transfer?:ReturnType<typeof transferEvidence>};
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Mirrors and silent catalog changes must not inherit a different service's track record. */
export function identity(m:ModelInfo,served:string,revision=''){
  return digest([m.providerId,m.id,served,revision,m.api,m.toolCall,m.vision,m.video,m.reasoning,
    m.contextWindow,m.maxOutputTokens,m.supportedReasoningLevels,m.reasoningSubset]);
}

type Result=Pick<Sample,'verdict'|'reworked'|'severe'>;
export function summarize(recent:readonly Result[]){
  const checks=recent.filter(s=>s.verdict!=='outage');
  const rate=(rows:readonly Result[])=>rows.filter(s=>s.verdict==='pass').length/Math.max(1,rows.length);
  const n=checks.length;
  // Small samples shrink towards a neutral prior. Use a separate fault signal for availability.
  const degraded=n>=8 && rate(checks.slice(4)) - rate(checks.slice(0,4))>=.5;
  return {n, success:(rate(checks)*n+2)/(n+4),
    rework:(checks.filter(s=>s.reworked).length+1)/(n+5),
    severe:checks.slice(0,8).filter(s=>s.severe).length, degraded,
    retry:(recent.filter(s=>s.verdict==='outage').length+1)/(recent.length+10)};
}

/** Only the trusted host supplies independent outcomes. Store bounded, non-textual evidence per scope.
 * One observation per task/role, even if two workers try to report a different final outcome. */
export function profiles(db:DatabaseSync,scope:string,now=Date.now){
  if(!scope.trim())throw Error('缺少画像隔离范围');
  const tenant=digest(scope);
  db.exec(`CREATE TABLE IF NOT EXISTS route_observations_v1(
    tenant TEXT NOT NULL, ticket TEXT NOT NULL, service TEXT NOT NULL, category TEXT NOT NULL,
    stamp INTEGER NOT NULL, verdict TEXT NOT NULL, reworked INTEGER NOT NULL, severe INTEGER NOT NULL,
    UNIQUE(tenant,ticket));
    CREATE TABLE IF NOT EXISTS route_features_v1(
      tenant TEXT NOT NULL, ticket TEXT NOT NULL, family TEXT NOT NULL, terms TEXT NOT NULL,
      PRIMARY KEY(tenant,ticket));
    CREATE INDEX IF NOT EXISTS route_recent_v1 ON route_observations_v1(tenant,service,category,stamp DESC);`);
  const select=db.prepare(`SELECT verdict,reworked,severe FROM route_observations_v1
    WHERE tenant=? AND service=? AND category=? AND stamp BETWEEN ? AND ?
    ORDER BY stamp DESC,rowid DESC LIMIT 32`);
  // Legacy receipts have no task fingerprint. Keep them for availability, not cross-task training.
  const aggregate=db.prepare(`WITH recent AS (
    SELECT f.family,f.terms,o.verdict,o.reworked,o.severe,o.stamp
    FROM route_observations_v1 o JOIN route_features_v1 f ON o.tenant=f.tenant AND o.ticket=f.ticket
    WHERE o.tenant=? AND o.service=? AND o.category=? AND o.stamp BETWEEN ? AND ?
      AND f.family<>? AND o.verdict IN ('pass','fail')
    ORDER BY o.stamp DESC,o.rowid DESC LIMIT 256)
    SELECT family,MIN(terms) AS terms,SUM(verdict='pass') AS pass,COUNT(*) AS attempts,
      SUM(reworked) AS rework,SUM(severe) AS severe
    FROM recent GROUP BY family ORDER BY MAX(stamp) DESC,family LIMIT 32`);
  return {
    record(s:Sample){
      if(![s.task,s.domain,s.role,s.service].every(v=>typeof v==='string'&&v.trim())||
        !['pass','fail','outage'].includes(s.verdict)||typeof s.severe!=='boolean'||typeof s.reworked!=='boolean'||
        (s.severe&&s.verdict!=='fail'))throw Error('无效验收样本');
      const ticket=digest([s.task,s.role]);
      const features=s.text?.trim()?sketch(s.text,tenant):undefined;
      db.exec('SAVEPOINT route_sample');
      try{
        const old=db.prepare('SELECT family FROM route_features_v1 WHERE tenant=? AND ticket=?').get(tenant,ticket);
        if(old&&old.family!==features?.family){
          db.exec('RELEASE route_sample');
          return false;
        }
        const result=db.prepare(`INSERT INTO route_observations_v1 VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(tenant,ticket) DO UPDATE SET verdict=excluded.verdict,
          severe=excluded.severe,reworked=MAX(route_observations_v1.reworked,excluded.reworked),stamp=excluded.stamp
          WHERE route_observations_v1.severe=0
          AND (excluded.severe=1 OR (route_observations_v1.verdict='fail'
            AND excluded.verdict='pass' AND excluded.reworked=1))
          AND excluded.service=route_observations_v1.service AND excluded.category=route_observations_v1.category`).run(tenant,ticket,digest(s.service),digest([s.domain,s.role]),
          now(),s.verdict,Number(s.reworked),Number(s.severe));
        if(result.changes===1&&features&&!old){
          db.prepare('INSERT INTO route_features_v1 VALUES(?,?,?,?)')
            .run(tenant,ticket,features.family,JSON.stringify(features.terms));
        }
        db.exec('RELEASE route_sample');
        return result.changes===1;
      }catch(error){
        db.exec('ROLLBACK TO route_sample; RELEASE route_sample');
        throw error;
      }
    },
    get(service:string,domain:string,role:string,text?:string):Profile{
      const t=now();
      const params=[tenant,digest(service),digest([domain,role]),t-30*86400000,t];
      const rows=select.all(...params);
      const base=summarize(rows.map(r=>({verdict:r.verdict as Sample['verdict'],severe:!!r.severe,reworked:!!r.reworked})));
      if(text===undefined)return base;
      const target=sketch(text,tenant);
      const families=aggregate.all(...params,target.family).map(r=>({
        ...r,terms:JSON.parse(String(r.terms))
      } as FamilyEvidence));
      const transfer=transferEvidence(target,families);
      // Repeated successes must not make an identical service look cheaper via the retry prior.
      const failures=rows.filter(r=>r.verdict==='outage').length;
      return {...base,transfer,retry:(failures+1)/(10+failures+transfer.distinct)};
    }
  };
}
