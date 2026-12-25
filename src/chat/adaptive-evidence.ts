import {createHash} from 'node:crypto';

type Sketch={family:string;terms:string[]};
export type FamilyEvidence=Sketch&{pass:number;attempts:number;rework:number;severe:number};
const digest=(salt:string,value:string)=>createHash('sha256').update(salt).update('\0').update(value).digest('hex');

/** Bounded, local lexical features. Never send task text or these digests to the route observer.
 * Normalized literals collapse retries that only change a numeric fixture. */
export function sketch(text:string,salt:string):Sketch{
  const normalized=text.slice(0,32768).normalize('NFKC').toLowerCase().replace(/\p{N}+/gu,'#')
    .replace(/\s+/gu,' ').trim();
  const units=normalized.match(/\p{Script=Han}|(?:(?!\p{Script=Han})[\p{L}_])+|#/gu)??[];
  const features=new Set<string>();
  let last='';
  for(const token of units){
    if(last)features.add(last+' '+token);
    if(token.length>1)features.add(token);
    last=token;
    if(features.size>=1024)break;
  }
  return {family:digest(salt,'v1:'+normalized),
    terms:[...features].map(x=>digest(salt,x).slice(0,16)).sort().slice(0,128)};
}

/** One vote per family, regardless of trial count. Similarity increases the amount of
 * transferable evidence. A broad domain alone contributes at most two observations. */
export function transferEvidence(target:Sketch,rows:readonly FamilyEvidence[]){
  const terms=new Set(target.terms);
  const seen=new Set([target.family]);
  const examples=[];
  for(const row of rows){
    if(seen.has(row.family))continue;
    seen.add(row.family);
    if(!Number.isSafeInteger(row.attempts)||row.attempts<=0||
      ![row.pass,row.rework,row.severe].every(n=>Number.isSafeInteger(n)&&n>=0&&n<=row.attempts)||
      row.terms.length>128||new Set(row.terms).size!==row.terms.length)throw Error('无效验收统计');
    const overlap=row.terms.filter(t=>terms.has(t)).length;
    const similarity=2*overlap/Math.max(1,terms.size+row.terms.length);
    // Very close paraphrases do not establish transfer to a new problem.
    if(similarity>=.9)continue;
    examples.push({row,similarity});
  }
  const prior=Math.min(.2,2/Math.max(1,examples.length));
  let additional=0,passed=0,rework=0,severe=0;
  for(const {row,similarity} of examples){
    const weight=prior+(1-prior)*similarity;
    additional+=(1-prior)*similarity;
    passed+=weight*row.pass/row.attempts;
    rework+=weight*row.rework/row.attempts;
    severe+=Number(row.severe>0);
  }
  // Beta(2,2) smoothing, with fractional evidence. Dispersion is not a calibrated guarantee.
  const information=Math.min(.2*examples.length,2)+additional;
  const success=(passed+2)/(information+4);
  return {distinct:examples.length,information,success,rework:(rework+1)/(information+5),severe,
    uncertainty:Math.sqrt(success*(1-success)/(information+5))};
}
