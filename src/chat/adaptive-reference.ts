/** Host-only, frozen evaluation. Neither a winning policy nor a reference grants dispatch rights. */
type Training={family:string;scores:readonly number[]};
type Trial={family:string;dynamic:number;fixed:number;severe:boolean};
const score=(v:number)=>Number.isFinite(v)&&v>=0&&v<=1;
function independent(set:Set<string>,id:string){
  if(!id?.trim()||set.has(id))throw Error('缺少任务族或验收集重叠');
  set.add(id);
}
export function chooseReference(services:readonly string[],training:readonly Training[]){
  const families=new Set<string>(),unique=new Set<string>();
  for(const id of services)independent(unique,id);
  if(!training.length||!services.length)throw Error('缺少独立训练记录');
  const sums=services.map(()=>0);
  for(const row of training){
    independent(families,row.family);
    if(row.scores.length!==services.length)throw Error('训练样本不完整');
    for(let i=0;i<sums.length;i++){
      const value=row.scores[i]!;
      if(!score(value))throw Error('无效验收得分');
      sums[i]=sums[i]!+value;
    }
  }
  const reference=services[sums.indexOf(Math.max(...sums))]!;
  return Object.freeze({reference,services:Object.freeze([...services]),seen:(id:string)=>families.has(id)});
}

// One-sided sign test conditional on discordant families. Accumulate in log space.
// This evaluates one prespecified comparison, not a search over thresholds or model pairs.
export function upperTail(wins:number,n:number){
  if(!wins)return 1;
  let log=-n*Math.LN2,sum=0;
  for(let i=n;i>=wins;i--){
    sum+=Math.exp(log);
    log+=Math.log(i)-Math.log(n-i+1);
  }
  return Math.min(1,sum);
}

export function validatePolicy(reference:ReturnType<typeof chooseReference>,rows:readonly Trial[]){
  const held=new Set<string>();
  let wins=0,losses=0,defects=0,gain=0;
  for(const r of rows){
    independent(held,r.family);
    if(reference.seen(r.family)||!score(r.dynamic)||!score(r.fixed)||typeof r.severe!=='boolean')
      throw Error('配对数据不独立或不完整');
    gain+=r.dynamic-r.fixed;
    if(r.dynamic>r.fixed)wins++;
    if(r.dynamic<r.fixed)losses++;
    if(r.severe)defects++;
  }
  const tail=upperTail(wins,wins+losses);
  return Object.freeze({reference:reference.reference,services:reference.services,n:rows.length,
    wins,losses,defects,tail,dynamic:rows.length>=30&&!defects&&gain>0&&wins>losses&&tail<=.05});
}

export type ReferenceGate={
  assessment:ReturnType<typeof validatePolicy>;
  // Host binds the frozen model versions and policy revision, and must renew after drift.
  revision:string;until:number;
};
