/** Separate choosing a feasible plan from evaluating one known event stream.
 * These signals influence recommendations only. They never establish permission. */
export function needsConstraintReview(text:string):boolean {
  const objective=/最[多少低高大小优短长省]|可行(?:解|的|方案|路径)|\b(?:minimi[sz]e|maximi[sz]e|minimum|maximum|cheapest|shortest|optimal|feasible)\b/iu;
  const choices=/任选|任意选|选择|选取|选出|可选|挑选|分配|分组|排班|安排|排列|组合|子集|配对|每[个次项批].{0,8}(?:任选|可以|可用)|\b(?:choose|allocate|assign|subset|arrange|schedule|select|permutation)\b/iu;
  const limit=/不(?:得|能|超|少|低|重|同)|至少|必须|至多|最多|只[能许]|恰好|互斥|相邻|约束|同时满足|上限|容量|\b(?:must|at least|at most|cannot|exactly|adjacent|capacity|subject to|without)\b/iu;
  // Looking up a maximum or describing an algorithm requires no search.
  return text.length<=8192 && objective.test(text) && choices.test(text) && limit.test(text)
    && /求|计算|有多少|多少种|返回|输出|找出|给出|制定|\b(?:find|return|output|compute|calculate|determine|give)\b/iu.test(text)
    && !/仅(?:解释|翻译|改写)|只(?:解释|翻译|改写)|\b(?:translate|paraphrase) only\b/iu.test(text);
}

/** A short, explicit stream with one final answer is often a single pass. Do not
 * collapse independent inputs, per-step evidence, visible side effects or a search. */
export function compactTrace(text:string):boolean {
  if(text.length>480 || !/返回|输出|只答|只给|\b(?:return|output)\b/iu.test(text)) return false;
  if(!/顺序|依次|逐个|按序|序列|\b(?:in order|sequentially|sequence)\b/iu.test(text)) return false;
  if(/每(?:轮|步|次的|一步)|逐步|明细|中间|证明|所有方案|每个事件|展示过程|逐条|逐项|并发|同时|互斥|死锁|竞态|鉴权|权限|安全|审计|发布|部署|支付|写入|数据库|跨服务|跨系统|事务|副作用|外部|文件|截图|代码|测试|排查故障|故障排查|依赖|优先级|专家|独立(?:专家|人员)|\b(?:concurrent|each step|all steps|every step|transaction|security|deploy|code|file|agent|independent expert)\b/iu.test(text)) return false;
  const sequences=text.match(/[+-]?\d+(?:\s*[,，]\s*[+-]?\d+){2,}/gu);
  if(sequences?.length!==1 || sequences[0]!.split(/[,，]/u).length>16) return false;
  // Small bounded traces still need outside help when several independent
  // branches can affect the next step. An if/else pair is one branch.
  const guards=text.match(/如果|若|仅当|只有|除非|当.{1,16}时|\b(?:if|unless|whenever)\b/giu);
  return guards?.length===1 && !needsConstraintReview(text);
}
