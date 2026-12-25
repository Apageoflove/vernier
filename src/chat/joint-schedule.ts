/** Rank role/model pairs locally after applying policy and the operator's capability floor. */
import { eligibleSource } from './direct-route.ts';
import { compactTrace, needsConstraintReview } from './routing-risk.ts';
import type { ExpertRouteProfile } from './expert-route.ts';
import { describeModelReasoning } from './model-reasoning.ts';
import { estimateMicros } from './supervisor-routing.ts';
import type { ModelInfo, ThinkingLevel } from './types.ts';

type Request = {
  text:string; qualified?:boolean; mainModel?:string|null; roles:readonly ExpertRouteProfile[]; complex:boolean; explicit?:string;
  ranked:readonly {name:string;score:number}[]; models:readonly ModelInfo[];
  limit:number; budget:number|null; preferred:ThinkingLevel; overrides:Record<string,string|null|undefined>;
  eligible:(model:ModelInfo)=>boolean;
};
type Pair = {role:string;fingerprint:string;model:string;thinking:ThinkingLevel;ceiling:number;score:number;alternate?:string};
const specializations:Record<string,RegExp>={
  'visual-validator':/像素|截图|视觉回归|visual regression/iu,
  'asset-generator':/素材生成|资产生成|asset generation/iu,
  'script-writer':/分镜|剧本|screenplay/iu,
  'editor':/剪辑|音画同步|剪接/iu,
  'motion-coder':/动效|运动曲线|motion design/iu,
};

/** Local evidence gate, not a calibrated probability. A closed answer with few coupled decisions
 * does not warrant a second model just because its prompt mentions a review or several modules. */
export function delegationNeed(text:string):'direct'|'forbidden'|'specialist' {
  if (/(?:不要|不用|禁止|不得|严禁)(?:委派|委托|委任|分派|派发|调用子|使用专家|调用专家|找专家)|仅主线|no delegation|(?:do|must) not delegate/iu.test(text)) return 'forbidden';
  if (needsConstraintReview(text)) return 'specialist';
  const review=/独立.{0,8}(审|核|查|验)|交叉验证|并行.{0,10}(证据|排查|检查)|independent review/iu.test(text);
  const coupled=/跨(?:模块|域|服务|系统)|依赖拓扑|cross[- ](?:domain|service|module)/iu.test(text);
  if ((!review && !coupled) || compactTrace(text)) return 'direct';
  const closed=/返回|输出|多少|几个|计算|求出|统计|转换为|转成|格式化|提取|只答|只给|\b(?:return|output|count|calculate)\b/iu.test(text);
  const conditions=text.match(/如果|否则|若|除非|仅当|只有|不(?:得|允许)|必须|每次|同时|优先|冲突|失败|超时|重复|回滚|重试|依赖|并发|\b(?:unless|if|otherwise|except|retry|concurrent)\b/giu)?.length ?? 0;
  const ordered=/依次|顺序|轮次|序列|过程|状态|事件|逐个|逐步|先后|逐轮|\b(?:sequence|order|steps?)\b/iu.test(text);
  const dense=(text.match(/[+-]?\d+(?:\.\d+)?|[→,，;；]/gu)?.length ?? 0)>=18;
  // Dense inputs are often one map, fold or lookup. Escalate a closed task only when
  // a state transition interacts with a distinct exception or a cross-boundary rule.
  const exceptional=/否则|除非|仅当|若.{0,16}则|冲突|失败|异常|超时|回滚|重试|互斥|违约|优先级|unless|otherwise|rollback|retry/iu.test(text);
  if (exceptional && (conditions>=3 || (ordered && dense) || (coupled && conditions>=2 && dense))) return 'specialist';
  if (closed) return 'direct';
  return review || /依赖拓扑|安全审计|权限边界|数据一致性|竞态|并发|故障|回归|视觉回归|截图|排查|审查|复核/iu.test(text) ? 'specialist' : 'direct';
}

/** Re-evaluate for every task. The second choice is advisory and never authorizes a retry. */
export function jointSchedule(input:Request):{pick:Pair|null;rejected:Record<string,number>} {
  const rejected:Record<string,number>={};
  const skip=(reason:string)=>{ rejected[reason]=(rejected[reason]??0)+1; };
  const pairs:Pair[]=[];
  const need=delegationNeed(input.text);
  if (!input.complex || !Number.isSafeInteger(input.limit) || input.limit<1 || input.budget===null ||
    !Number.isSafeInteger(input.budget) || input.budget<0 ||
    need==="forbidden" || (!input.explicit && !input.qualified && need==="direct")) {
    return {pick:null,rejected:{main:1}};
  }
  const vision=/截图|图像|视觉差异|screenshot/iu.test(input.text);
  for (const role of input.roles) {
    if (input.explicit && role.name!==input.explicit) continue;
    if (!role.fingerprint || !role.tools.includes('read')) {skip('role');continue;}
    const score=input.explicit?100:Math.max(input.ranked.find(r=>r.name===role.name)?.score??0,
      specializations[role.name]?.test(input.text)?5:0);
    if (!score) continue;
    const pin=Object.hasOwn(input.overrides,role.name) ? input.overrides[role.name] : undefined;
    for (const model of input.models) {
      if (pin && pin!==model.id) {skip('pin');continue;}
      if (!eligibleSource(model,'child') || model.id.startsWith('auto/') || !model.toolCall ||
        (vision && !model.vision) || model.contextWindowKnown!==true || !Number.isSafeInteger(model.contextWindow)
        || model.contextWindow<input.limit+2048 || !Number.isSafeInteger(model.maxOutputTokens) || model.maxOutputTokens<1) {
        skip('capability');continue;
      }
      const thinking=input.preferred;
      if (thinking!=='off' && !model.supportedReasoningLevels?.includes(thinking)) {skip('effort');continue;}
      try { if (!describeModelReasoning(model).supported.includes(thinking)) {skip('effort');continue;} }
      catch {skip('effort');continue;}
      const rates=model.pricing;
      if (!rates || ![rates.prompt,rates.completion].every(n=>Number.isFinite(n)&&n>=0)) {skip('unpriced');continue;}
      const ceiling=estimateMicros(model,model.contextWindow+model.maxOutputTokens);
      if (ceiling===undefined || ceiling>input.budget || !input.eligible(model)) {skip('budget');continue;}
      pairs.push({role:role.name,fingerprint:role.fingerprint,model:model.id,thinking,ceiling,score});
    }
  }
  pairs.sort((a,b)=>b.score-a.score || a.ceiling-b.ceiling || a.role.localeCompare(b.role,'en') || a.model.localeCompare(b.model,'en'));
  const first=pairs[0];
  // An explicit cross-check may benefit from a different model. Stay in the same
  // priced and permitted role, after applying all pins and the hard spend ceiling.
  const independent=input.mainModel && /交叉验证|交叉核对|cross[- ]check/iu.test(input.text);
  const pick=first && independent && first.model===input.mainModel
    ? pairs.find(p=>p.role===first.role && p.model!==first.model) ?? first : first;
  if (!pick) return {pick:null,rejected};
  const alternate=pairs.find(p=>p.role===pick.role && p.model!==pick.model);
  if (alternate) pick.alternate=alternate.model;
  return {pick,rejected};
}
