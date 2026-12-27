/** Magpie's /models is a discovery feed. Only the host's checked provider/model pairs grant Auto access. */
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, normalize, resolve } from 'node:path';
import type { CustomProvider, ModelInfo } from './types.ts';
import type { DirectKey } from './direct-route.ts';

export type BillingTier = 'plan' | 'free' | 'metered';
export const tiers: readonly BillingTier[] = ['plan', 'free', 'metered'];
export const tierName: Record<BillingTier,string> = {plan:'套餐额度', free:'免费', metered:'按量付费'};
type Row = Record<string, unknown>;
const object = (x: unknown): x is Row => !!x && typeof x === 'object' && !Array.isArray(x);
const rows = (x: unknown): Row[] => Array.isArray(x) ? x.filter(object) : [];
const freshMs = 15 * 60_000;
function file(dir: string, name: string): unknown {
  const path = join(dir, name);
  const st = lstatSync(path);
  if (!st.isFile() || st.isSymbolicLink() || st.size > 4*1024*1024 || realpathSync.native(path) !== path)
    throw Error('Magpie 数据文件不可用');
  return JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));
}
function date(value: unknown) {
  return typeof value === 'string' ? Date.parse(value) : NaN;
}

/** A wallet balance is not a plan. An exhausted/expired plan must never silently become a paid route. */
function allowance(provider: Row, quotas: Row, plugins: Row[], now: number): BillingTier | 'blocked' | undefined {
  const plugin = plugins.filter(p => p.id === provider.id);
  if (plugin.length > 1 || plugin[0]?.signedIn === false) return 'blocked';
  const accounts = rows(plugin[0]?.accounts);
  const bindings = accounts.map(a => a.accountId).filter(id => typeof id === 'string' && id);
  if (accounts.length && bindings.length !== accounts.length) return 'blocked';
  const prefix = provider.id + '/';
  const entries = Object.entries(quotas).filter(([key, item]) => key.startsWith(prefix) &&
    (!bindings.length || bindings.some(id => key === prefix + id)) && object(item) &&
    object(item.quota) && item.quota.provider === provider.id && !key.startsWith(prefix+'balance '));
  const results: BillingTier[] = [];
  for (const [key, item] of entries) {
    const q = (item as Row).quota as Row;
    const paidPlan = key.startsWith(prefix+'plan ') || (typeof q.plan==='string' && !!q.plan.trim());
    const free = provider.routing === 'free' || (typeof q.plan==='string' && /\bfree\b|免费/i.test(q.plan));
    if (!paidPlan && !free) continue;
    const age = now - date((item as Row).at);
    if (!(age >= -5000 && age <= freshMs) || (q.until && !(date(q.until) > now))) return 'blocked';
    // Auxiliary windows (video, tools, extra credits) are not text entitlements.
    const windows = rows(q.windows).filter(w => w.aside !== true);
    if (!windows.length || windows.some(w => typeof w.used !== 'number' || !(w.used >= 0 && w.used < 100) ||
      (w.resetsAt && !(date(w.resetsAt) > now)) || (typeof w.limit === 'number' &&
      (!(w.limit > 0) || (typeof w.amount === 'number' && w.amount >= w.limit))))) return 'blocked';
    results.push(free ? 'free' : 'plan');
  }
  // A model id cannot pin one account out of a pool. Do not promise the best account's tariff to all.
  if (results.length && (results.length !== (bindings.length || 1) || new Set(results).size > 1)) return 'blocked';
  return results[0];
}

export function openRoutes(models: readonly ModelInfo[], config: unknown, quotas: unknown, plugins: unknown, now: number) {
  const allowed = new Map<string, BillingTier>();
  if (!object(config) || !Array.isArray(config.providers) || !object(quotas) || !Array.isArray(plugins)) return allowed;
  const providers = rows(config.providers);
  for (const p of providers) {
    if (typeof p.id !== 'string' || !/^[\w.-]+$/.test(p.id) || /^(auto|group)$/i.test(p.id) ||
        p.hidden || p.off || p.disabled || p.enabled === false || providers.filter(q => q.id === p.id).length !== 1 ||
        !Array.isArray(p.models)) continue;
    const tier = allowance(p, quotas, rows(plugins), now);
    if (tier === 'blocked') continue;
    for (const name of p.models) {
      if (typeof name !== 'string' || !name || name !== name.trim() || name.startsWith('/') ||
          (Array.isArray(p.delisted) && p.delisted.includes(name))) continue;
      const id = p.id + '/' + name;
      const matches = models.filter(m => m.id === id);
      const m = matches[0];
      if (matches.length !== 1 || m.source !== 'magpie' || m.providerId !== 'magpie') continue;
      const price = m.pricing;
      if (tier) allowed.set(id, tier);
      else if (price && [price.prompt,price.completion].every(x=>Number.isFinite(x) && x>=0))
        allowed.set(id, Object.values(price).every(x=>x===0) ? 'free' : 'metered');
    }
  }
  return allowed;
}

export type AutoPool = {models:ModelInfo[]; tiers:ReadonlyMap<string,BillingTier>};
type Imports = {
  models:readonly ModelInfo[];
  providers:readonly CustomProvider[];
  directKey:(id:string)=>DirectKey|undefined;
};
// Authority belongs to a host-side snapshot. Picker objects, pasted IDs and discovery cannot mint it.
const bindings = new WeakMap<ModelInfo,DirectKey>();
export const checkedImport = (model:ModelInfo) => bindings.get(model);
/** Called at the last serialization boundary, including follow-ups on an existing session. */
export function requireChecked(pool:AutoPool, info:ModelInfo, expected?:BillingTier) {
  const tier=pool.tiers.get(info.id);
  const match=pool.models.find(m=>m.id===info.id);
  if (!tier || !match || match.source!==info.source || match.providerId!==info.providerId ||
      (match.source!=='magpie' && !checkedImport(match)) || !match.toolCall || match.api!==info.api ||
      (expected && tier!==expected))
    throw Error('Auto 已暂停：模型授权、计费方式或可用额度已变化，请重新选择');
  return tier;
}
// A host snapshot is advisory only. Key it by this authorization snapshot so stale
// evidence cannot follow a recycled model object or widen another account's pool.
type Scores = ReadonlyMap<string,number>;
const published=new WeakMap<ReadonlyMap<string,BillingTier>,Map<string,Scores>>();
const releaseKey=(id:string)=>id.toLowerCase().replace(/[ ._]+/g,'-');
export function attachBenchmarks(tiers:ReadonlyMap<string,BillingTier>,data:unknown,now:number) {
  published.delete(tiers);
  if(!object(data)||data.version!==1||data.source!=='https://artificialanalysis.ai/leaderboards/models'||
     typeof data.observedAt!=='number'||!Number.isFinite(data.observedAt)||data.observedAt>now||
     now-data.observedAt>30*86400000||!Array.isArray(data.rows)||data.rows.length>5000)return;
  const indexed=new Map<string,Scores>(),duplicates=new Set<string>();
  for(const row of rows(data.rows)){
    if(typeof row.release!=='string'||typeof row.shortName!=='string'||typeof row.isReasoning!=='boolean'||
       !object(row.scores)||!(row.suffix===null||typeof row.suffix==='string'))continue;
    const mode=row.suffix?.toLowerCase()??(row.isReasoning?'reasoning':'off');
    const label=releaseKey(row.shortName.replace(/ \([^()]+\)$/,''));
    const slug=releaseKey(row.release);
    // A dated revision in the published name is more specific than its family slug.
    const id=label.startsWith(slug+'-')?label:slug;
    const key=id+'|'+mode;
    if(!/^[a-z0-9-]+$/.test(id)||!/^[a-z]+$/.test(mode))continue;
    if(indexed.has(key)){duplicates.add(key);continue;}
    const valid=new Map<string,number>();
    for(const [k,v] of Object.entries(row.scores))
      if(typeof v==='number'&&Number.isFinite(v)&&v>=0&&v<=1)valid.set(k,v*100);
    const score=row.intelligenceIndex;
    valid.delete('index');
    if(typeof score==='number'&&Number.isFinite(score)&&score>=0&&score<=100)valid.set('index',score);
    indexed.set(key,valid);
  }
  for(const key of duplicates)indexed.set(key,new Map());
  published.set(tiers,indexed);
}
export function benchmarkFor(tiers:ReadonlyMap<string,BillingTier>|undefined,id:string,effort:string) {
  if(!tiers?.has(id)||/^(?:auto|group)\//i.test(id))return;
  const list=published.get(tiers);
  if(!list)return;
  const key=releaseKey(id.split('/').at(-1)!)+'|';
  return list.get(key+effort)??(effort!=='off'?list.get(key+'reasoning'):undefined);
}

export function magpieSelection(runtime: string, gateway: string) {
  const held = new Map<string, number>();
  function gatewayPool(models: readonly ModelInfo[]) {
    const empty = { models: [], tiers: new Map<string,BillingTier>() };
    try {
      // The location is a host setting. Never read a workspace file, renderer URL or remote share.
      const configured = process.env.HARNESS_MAGPIE_DATA;
      const binding = configured ? {version:1,dataDir:configured} : file(join(runtime,'chat'),'magpie-auto.json');
      if (!object(binding) || binding.version!==1 || typeof binding.dataDir!=='string' ||
          !isAbsolute(binding.dataDir) || /^[\\/]{2}/.test(binding.dataDir)) return empty;
      const dir = resolve(binding.dataDir);
      if (normalize(binding.dataDir) !== dir || realpathSync.native(dir)!==dir) return empty;
      const gate = file(dir,'gateway.json');
      if (!object(gate) || typeof gate.addr!=='string' || !/^(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(gate.addr) ||
          gateway !== 'http://'+gate.addr) return empty;
      const now=Date.now();
      const selected=openRoutes(models,file(dir,'providers.json'),file(dir,'quotas.json'),file(dir,'plugin-providers.json'),now);
      return {models:models.filter(m => selected.has(m.id)), tiers:selected};
    } catch {
      // A partial write, unreadable catalog or malformed account state grants no authority.
      return empty;
    }
  }
  function pool(live:readonly ModelInfo[], imports?:Imports):AutoPool {
    // A disconnected gateway must have no effect on a separately authorized account.
    const {models,tiers:selected}=gatewayPool(live);
    if(imports){
      const index=new Map(imports.models.map(m=>[m.id,m]));
      for(const owner of imports.providers){
        if(!owner.enabled)continue;
        for(const entry of owner.models){
          if(!entry.autoBilling)continue;
          const id='custom:'+owner.id+'/'+entry.id;
          const raw=index.get(id);
          const key=imports.directKey(id);
          if(!raw || !key || !raw.toolCall || raw.source!=='custom' || raw.providerId!==owner.id ||
              key.api!==raw.api || key.id!==id || selected.has(id))continue;
          const snapshot={...raw};
          bindings.set(snapshot,key);
          models.push(snapshot);
          selected.set(id,entry.autoBilling);
        }
      }
    }
    const now=Date.now();
    for(const [id,until] of held){
      if(until>now)selected.delete(id);
      else held.delete(id);
    }
    // No web fetches or comparative inference on the execution path.
    try{attachBenchmarks(selected,file(join(runtime,'chat'),'aa-benchmarks.json'),now);}
    catch{/* Optional or partially replaced snapshot. Authorization is independent. */}
    return {models:models.filter(m=>selected.has(m.id)),tiers:selected};
  }
  return {pool, hold:(id:string) => held.set(id,Date.now()+freshMs)};
}
