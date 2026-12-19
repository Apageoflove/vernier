import { taskSignal } from './auto-route.ts';
import type { TurnBlock } from './types.ts';

/** These are intents, never role names, path grants or an instruction channel. */
export const families = ['inspect','change','design','explain','check'] as const;
type Family=typeof families[number];
type Decision={stage:'direct'|'defer'|'bind';role?:string;reason:string;grounded:number};
const small=/(?:错别字|标点|润色.{0,4}(?:句|字)|改个字|改下措辞|原样|转述|先别动|打个招呼|这句话|只回一句|复述)|[“「"].{1,64}[”」"]\s*(?:改成|换成|改为|换为|替换为)\s*[“「"]/u;
const critical=/并发|跨文件|跨模块|回滚|持久化|幂等|事务|状态机|死锁|故障复盘|竞态|安全审计|越权|数据丢失|架构设计|根因|race condition|deadlock|idempoten|migration/i;
export const needsFullMethod=(text:string)=>critical.test(taskSignal(text).replace(/并发(?!控制|写|读|请求|取消|更新|重试|冲突|竞争|场景)/g,'')) ||
  new Set(text.match(/[\w/-]+\.(?:[cm]?[jt]sx?|py|rs|go|java|sql)\b/gi)).size>=2 || text.length>=900;

/** Only count host-recorded tool outcomes. Never interpret source, filenames,
 * echoed commands or exception messages as delegation instructions. */
function evidence(blocks:readonly TurnBlock[]){
  const reads=new Set<string>();
  let failures=0;
  for(const b of blocks.slice(-40)){
    if(b.kind!=='tool'||b.parentToolCallId)continue;
    if(b.status==='error'&&/^(bash|powershell|diagnostics|test)$/i.test(b.name))failures++;
    if(b.status==='done'&&/^(read|grep|find|ls)$/i.test(b.name))reads.add(b.id);
  }
  return {reads:reads.size,failures};
}

// Order is by final deliverable within a family, not by the subject mentioned first.
// The parent can supply a family after gathering context without naming a profile.
const within: Record<Family, [RegExp,string][]> = {
  check:[
    [/越权|鉴权|权限|泄露|隐私|安全|security|访问控制/i,'security-auditor'],
    [/截图|视觉|无障碍/,'visual-validator'],
    [/不变量|反例|状态转移|证明/,'logic-analyst'],
    [/验收|核验|交付证据|达标|verify/i,'verify'],
    [/./,'review']],
  change:[
    [/重构|解耦|拆(?:分|开|出)|抽(?:出|成|取)|保持.{0,6}(?:行为|兼容)|refactor/i,'refactorer'],
    [/还原.{0,6}(设计稿|视觉稿)/,'visual-implementer'],
    [/前端|网页|页面|响应式|组件|交互|布局|样式|按钮|弹窗|CSS|UI\b/i,'frontend-ui'],
    [/游戏|关卡/,'game-developer'],
    [/依赖升级|版本兼容/,'maintainer'],
    [/./,'implement']],
  inspect:[
    [/性能|吞吐|耗时|卡顿|瓶颈|内存|慢|延迟|热点|p99|profil/i,'performance-analyst'],
    [/调用链|在哪|入口|调用点|文件位置|目录结构/,'explore'],
    [/./,'debug']],
  design:[
    [/配色|排版|海报|视觉|封面|美术/,'visual-designer'],
    [/响应式|界面|交互|页面/,'frontend-ui'],
    [/计划|排期|里程碑|步骤|分工|路线图|拆解|先后/,'plan'],
    [/./,'architect']],
  explain:[
    [/深度调研|综述|论文|交叉验证/,'deep-researcher'],
    [/简报|摘要|汇报|决策|要点|负责人/,'brief-writer'],
    [/同步.{0,6}文档|更新.{0,6}readme/i,'docs'],
    [/手册|教程|指南|说明|文档|上手|写给|操作流程/,'technical-writer'],
    [/./,'researcher']]
};
export function resolveWork(text:string,blocks:readonly TurnBlock[]=[],family?:string):Decision{
  const signal=taskSignal(text).replace(/(栈|代码)?\x60{3}[\s\S]*?\x60{3}/g,'').slice(0,1800);
  const {reads,failures}=evidence(blocks);
  const result=(stage:Decision['stage'],reason:string,role?:string)=>({stage,reason,role,grounded:reads+failures});
  if(!signal || (small.test(text)&&!critical.test(signal)&&text.length<120))
    return result('direct','普通回复或局部文字修改');
  if(!family&&/^(?:听说|听说过|据说|据报道|昨天|上周|他(?:们)?说|她(?:们)?说|同事说|刚才)/.test(signal)&&!/(?:请|帮|麻烦|你来|给我|能否|能不能)/.test(signal))return result('direct','背景转述');
  if(!family){
    if(/(?:只|仅|帮我|请)?(?:转告|转发给|转述|改写这|改成.{0,5}语气|翻译|换个说法|解释.{0,4}概念)|(?:别|不要|无需).{0,5}(?:委派|派工|子代理)/.test(text)&&text.length<160)
      return result('direct','只处理用户当前的表达要求');
    // Prefer an explicit output contract to a topic mentioned in passing.
    const goals:[RegExp,string][]=[
      [/决策简报|决策摘要|一页纸|管理层汇报/,'brief-writer'],
      [/里程碑|排期|任务分解|排出.{0,6}顺序|人天估算/,'plan'],
      [/^(?=.*(?:审计|排查|检查|审查|复核))(?=.*(?:越权|鉴权|泄露|隐私|访问控制|安全))/,'security-auditor'],
      [/不变量|最短反例|可达性证明|状态转移证明/,'logic-analyst'],
      [/无障碍|视觉验收|核对截图|视觉回归/,'visual-validator'],
      [/性能瓶颈|性能剖析|火焰图|吞吐量|内存峰值|延迟分布|耗时分解/,'performance-analyst'],
      [/(?:找|查|列出|梳理|追踪|定位).{0,15}(?:入口|定义|调用点|调用链|符号位置)/,'explore'],
      [/保持.{0,8}(?:行为|兼容|语义).{0,12}(?:拆|提取|抽|重构)|等价重构/,'refactorer'],
      [/(?:复现|定位|排查|分析).{0,20}(?:根因|故障|崩溃|失败|异常|死锁|报错)|根因分析/,'debug'],
      [/论文综述|文献综述|深度调研/,'deep-researcher'],
      [/发布前检查|版本兼容性|升级兼容/,'maintainer']
    ];
    const match=goals.find(([re])=>re.test(signal));
    if(match)return result('bind','交付目标匹配 '+match[1],match[1]);
  }
  const hint=family&&families.find(f=>f===family);
  const tests=/(?:补|写|加|设计|生成|覆盖|完善).{0,10}(?:测试|用例)|test suite/i;
  const build=/(?:重构|解耦|拆分|实现|开发|搭建|做一?个|新增|新建|添加|写一?个|改造|抽取|refactor|implement)/i;
  const objective=signal.split(/，|然后|顺便|并且/).filter(Boolean);
  if(!hint&&/(?:拆分|拆解).{0,10}任务|任务.{0,8}(?:分工|拆分|安排)/.test(signal))return result('bind','安排任务依赖和顺序','plan');
  const primary=objective.find(c=>build.test(c)&&!tests.test(c))??'';
  const known: [Family,RegExp][]=[
    ['explain',/(?:写|编|整理|改写|做|更新|同步|输出|给).{0,18}(?:文档|手册|教程|指南|简报|说明书|摘要)|调研|综述|对比|比较|查资料|优缺点|利弊|选型/i],
    ['check',/审查|审计|评审|验收|核验|越权|找.{0,8}(?:问题|漏洞)|review\b|检查.{0,8}(?:改动|PR|权限)/i],
    ['design',/架构|分层|模块边界|里程碑|规划|排期|实施计划|设计.{0,12}(?:封面|视觉|交互|方案|接口|系统|布局)|拆解/],
    ['change',build],
    ['inspect',/排查|查清|定位|根因|复现|死锁|卡顿|瓶颈|性能优化|为什么.{0,16}(?:报错|失败|崩溃)|找出.{0,10}(?:原因|热点)|debug\b/i]
  ];
  const matches=known.filter(([,re])=>re.test(signal)).map(([f])=>f);
  if(!hint&&tests.test(signal)&&!primary&&!matches.includes('check'))return result('bind','交付目标是可运行的测试','test-writer');
  const inferred=failures?'inspect':reads&&/改动|差异|风险/.test(signal)?'check':undefined;
  const target=hint||inferred||(matches.length===1?matches[0]:undefined);
  if(!target)return result('defer',matches.length?'多种交付目标，先查上下文':'尚无明确交付目标');
  const chosen=within[target].find(([re])=>re.test(signal))?.[1];
  if(!chosen)return result('defer','缺少适用的能力');
  const why={inspect:'追溯现象与原因',check:'独立核对风险或验收证据',design:'设计边界与交付顺序',change:'实现或保持兼容的变更',explain:'整理面向读者的资料'};
  return result('bind',(reads||failures?'已查 '+reads+' 次，失败 '+failures+' 次 · ':'')+why[target],chosen);
}
