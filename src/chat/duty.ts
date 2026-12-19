import {methods} from './native-methods.ts';
import {taskSignal} from './auto-route.ts';
import {resolveWork} from './late-binding.ts';
import type {scout} from './workspace-scout.ts';

export type Duty='查证'|'设计'|'实施'|'复核';
type Decision={stage:'bind'|'direct'|'defer';reason:string;role?:string;duty?:Duty;grounded:number;intent?:'metric'|'feature'};
const production=/新建|实现|改造|落地|补齐|新增|修复|开发|重构|搭建|写入|添加|编写|做出|补上|加上|创建|完善|写个|接入|搭一|修改|加一|做一|做个|补一|补充|build|implement|refactor|fix\b/i;
const audit=/审查|检查|核对|复核|验收|排查|审计|评估|达标|合格|找出|评审|review|audit|verify/i;
export function dutyOf(method:string):Duty{
  return Object.hasOwn(methods,method)?methods[method]![0]:'实施';
}

/** Only the user's requested deliverable may authorize implementation.
 * A workspace signal can choose a read-only method, never grant a tool. */
export function planDuty(text:string,scene?:ReturnType<typeof scout>):Decision {
  const t=text.normalize('NFKC').trim();
  const legacy=resolveWork(text);
  const grounded=scene?.reads.length??0;
  const bind=(role:string,why:string,duty=dutyOf(role)):Decision=>({stage:'bind',grounded,duty,role,reason:duty+' · '+why});
  const local=/^(?:你好|多谢|谢谢|收到|好的|暂停|停止任务|等一下|先停|停下|不用了|先别|暂时不|晚点|等等)|只(?:回复|回答|说|解释|翻译)|不要.{0,5}(?:委派|派工)|(?:这句话|这一句|这段话|语气|错字|措辞|翻译|润色)|[“「"].{1,60}[”」"].{0,16}(?:改|替换|换|写)成[“「"]|^(?:把|请把).{0,45}改为.{1,22}$/u;
  // A subject noun can resemble an editing request. Only a live action can reopen triage.
  const signal=taskSignal(t);
  const concrete=/(?:查证|调研|搜集|核验|核查|重构|抽取|拆分|实现|新增|排查|编写|修复|复核|审查)/.test(signal);
  const literal=/^(?:请|帮我)?(?:只|仅|原样|逐字|照着|把这句|将这句)?(?:回复|复述|复读|翻译|照抄|转述|润色)|(?:不要|禁止|无需|别).{0,5}(?:委派|派工|子代理)|[“「"].+[”」"].{0,10}(?:成|为)[“「"]/.test(t);
  if((legacy.stage==='direct'||(t.length<140&&local.test(t)&&!production.test(t)))&&(!concrete||literal||legacy.reason==='背景转述'))return {...legacy,role:undefined,stage:'direct',reason:'主会话直接处理'};
  const create=production.test(t)&&!/不要.{0,6}(?:改|写|执行)|不动代码|只读|仅分析|先别改/.test(t);
  const check=audit.test(t);
  const findings=/失败|复现|故障|异常|崩溃|报错|成因|根因|为何|为什么|死锁|错误原因|闪退|定位问题|traceback/i.test(t);
  // A metric and a measurement action identify an observation. A request for
  // executable benchmarks or an acceptance verdict is a different deliverable.
  const measure=/(?:量化|采样|统计|测量|测算|实测|测出|测一下|测一测|压测|基准测试|度量|measure|profile)/i;
  const metric=/(?:耗时|响应时间|峰值|分位数|延迟|吞吐|内存占用|帧率|利用率|时延|p\d{2}|latency|throughput)/i;
  if(measure.test(signal)&&metric.test(signal)&&!create&&!/(?:审查|合格|是否达标|验收|评审|整改|代码|用例|脚本|方案|报告模板)/.test(signal))return {...bind('performance-analyst','量化性能指标'),intent:'metric'};
  if(/(?:查证|查阅|搜集|核实).{0,25}(?:外部|权威|出处|官方)/.test(signal)&&!/论文|多源|综述/.test(signal))return bind('researcher','一手来源');
  if(create&&/(?:实现|新增|开发|补齐|修复|添加).{1,40}(?:功能|接口|逻辑|服务|模块)/.test(signal)&&!/页面|组件|前端|重构|抽取/.test(signal)&&/测试|用例/.test(signal))return {...bind('implement','功能交付和配套验证'),intent:'feature'};
  if(check&&/权限|鉴权|隐私|访问控制|越权|泄露|安全|敏感数据/.test(t))return bind('security-auditor','访问边界');
  if(check&&/可读性|可访问性|无障碍|读屏|对比度|键盘|焦点|视觉|截图|分辨率|色差|显示效果|排版/.test(t))return bind('visual-validator','实际呈现');
  if(/不变量|反例|可达性|严格证明|状态转移|证明.{0,20}(?:成立|正确|违反)|形式化/.test(t))return bind('logic-analyst','状态与证明');
  if(/里程碑|排期|人天|工期|优先级.{0,8}顺序|路线图|任务拆解|实施计划|先后顺序|分阶段/.test(t))return bind('plan','执行顺序');
  if(/架构|服务边界|职责划分|模块划分|系统设计|分层|模块边界|数据所有权|划分.{0,10}职责/.test(t)&&!check)return bind('architect','系统契约');
  if(/简报|一页纸|管理层|向领导|决策摘要/.test(t))return bind('brief-writer','决策材料');
  if(/综述|文献|论文|交叉核验|交叉查证|冲突.{0,6}(?:观点|来源|数据|结论)|多源/.test(t))return bind('deep-researcher','多源查证');
  if(/查证|调研|查资料|来源|官方资料|可靠出处|查找.{0,8}资料|搜集|查阅/.test(t))return bind('researcher','外部事实');
  if(/教程|操作指南|手册|上手指南|使用说明|入门指南/.test(t))return bind('technical-writer','使用说明');
  if(/测试用例|自动化测试|回归测试|单元测试|单测|集成测试|测试覆盖|测试脚本|回归用例|测试集|边界用例/.test(t)&&!/(?:并|再|顺便).{0,4}(?:补|写|加)/.test(t))return bind('test-writer','可运行用例');
  if(/重构|抽取|解耦|拆分.{0,8}(?:函数|模块|类)|保持.{0,12}(?:行为|接口|兼容|功能)|不改.{0,8}(?:行为|接口|功能)/.test(t))return bind('refactorer','保持行为');
  if(/性能|瓶颈|帧耗时|内存峰值|耗时分布|吞吐|延迟|热点|火焰图|profiling|p99/i.test(t))return bind('performance-analyst','性能测量');
  if(/调用(?:路径|关系|位置|链|方|点)|函数名|入口|定义位置|文件路径|具体位置|在哪|找出.{0,14}(?:定义|文件|函数)|符号|代码位置|目录结构/.test(t)&&!findings&&!create)return bind('explore','符号位置');
  if(check&&/补丁|改动|变更|回归风险|缺陷|代码质量|代码|diff|\bpr\b/i.test(t)&&!findings)return bind('review','已有改动');
  if(check&&/交付|验收|通过|实测|标准|符合|检查结果/.test(t))return bind('verify','验收证据');
  if(findings&&!/修复并|直接修复/.test(t))return bind('debug','失败证据');
  if(create&&/前端|组件|页面|界面|表单|交互|按钮|响应式|面板/.test(t))return bind('frontend-ui','交互实现');
  if(legacy.role)return bind(legacy.role,legacy.reason);
  if(scene?.role)return bind(scene.role,scene.reason,dutyOf(scene.role)==='实施'?'查证':dutyOf(scene.role));
  if(create)return bind('implement','交付变更');
  if(check&&/审查|评审|review/i.test(t))return bind('review','独立复核');
  return {...legacy,grounded};
}
