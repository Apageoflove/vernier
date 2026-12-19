/** Local evidence for proactive delegation. Pair an action with its object and
 * keep ambiguity with the parent. It can still choose Agent from the short catalog.
 * No prompt bodies, embeddings, project files or additional provider calls here. */
type Intent = readonly [role:string, object:RegExp, action:RegExp, diagnostic:RegExp];
const intents:Intent[]=[
 ['security-auditor',/权限|授权|隔离|令牌|账号|帐号|手机号|个人信息|凭证|隐私|auth\b|脱敏|安全|依赖配置/i,/检查|审查|审计|评估|暴露|核对|泄|越权|误发|风险|记录|校验|review/i,/越权|安全审计|敏感信息|密钥泄|鉴权|隐私泄|访问控制|数据泄露|permission boundary/i],
 ['test-writer',/用例|测试|单测|覆盖率|测试集|断言|unit tests?|regression/i,/补|加|覆盖|写|生成|增加|完善|设计|防|验证|add/i,/漏测|测试场景|单元测试|回归(测试|用例)|补测试|边界用例|测试覆盖/i],
 ['performance-analyst',/响应时间|耗时|响应.{0,15}(?:ms|秒)|内存|性能|延迟|速度|帧率|卡顿|掉帧|变慢|最慢|太慢|加载慢|请求慢|CPU|latency|throughput/i,/看|找|测|优化|分析|剖|瓶颈|热[点区]|降|加速|拆|慢|定位|压|比较|profile/i,/火焰图|性能(分析|剖析|基准|瓶颈)|性能调优|profiling|benchmark/i],
 ['review',/\bpr\b|diff|合并请求|提交|改动|补丁|变更|pull request|修改|patch/i,/审|查|检查|过一遍|看|遗漏|漏掉|把关|风险|问题|回归|review/i,/代码审查|审查代码|code review|审阅/i],
 ['debug',/失败|报错|错误|故障|不生效|中断|退出|不工作|异常|不对|收不到|崩|不起|卡住|不一致|没反应|失效|日志|\b[45]\d\d\b|traceback|exception/i,/查|为什么|定位|原因|恢复|复现|分析|问题|排|怎么|无法|修|追|看|诊断|why|debug/i,/根因|死锁|排障|排查|偶发|查日志|复现步骤|竞争条件|崩溃|数据竞争|race condition/i],
 ['explore',/调用|文件|仓库|源码|定义|代码|入口|函数|调用链|模块/i,/找|在哪|定位|从哪|翻|梳理|查|locate|where/i,/调用点|代码导航|原型|概念验证|可行性验证|小型验证|proof.of.concept|入口在哪|定义在哪|追踪调用/i],
 ['refactorer',/模块|函数|类|代码|实现|逻辑|文件|接口|重复/i,/重构|合并|抽取|抽出|拆分|精简|解耦|消除|重写|refactor/i,/等价重构|保持行为|(?:理顺|整理|简化).{0,18}(?:依赖|目录|调用关系)|向后兼容.{0,8}重构|重构.{0,15}不变/i],
 ['architect',/模块|边界|系统|服务|分层|扩展|分片|容灾|租户|组件|依赖|职责|架构|库存|迁移|分布式/i,/拆|划|分|设计|组织|扩容|规范|怎么搭|如何搭|演进|解耦|比较|选择|方案|设计/i,/架构设计|服务边界|分层设计|可扩展性|职责边界|横向扩展|设计模式|系统设计/i],
 ['plan',/任务|工作|阶段|需求|步骤|里程碑|次序|清单|计划|上线|先后|迭代|排期|roadmap/i,/分|拆|列|安排|排出|先|做|拆解|规划|制定|按|准备|生成|梳理|整理/i,/里程碑|路线图|实施计划|开发计划|roadmap|拆解|排期|任务分解/i],
 ['frontend-ui',/前端|组件|交互|下拉|弹窗|拖拽|浮窗|页面|表单|导航|输入框|控件|按钮|菜单|折叠|焦点|Svelte|React|Vue|frontend/i,/做|实现|写|开发|构建|交互|添加|还原|支持|增加|修复|build|implement/i,/前端实现|响应式组件|组件开发|前端开发/i],
 ['visual-designer',/界面|间距|行高|留白|配色|色彩|层级|密度|字[体号]|字距|面板|标题|卡片|按钮|样式|视觉|导航|列表|文字|图标|侧栏|排版|间隔|颜色|主题/i,/改|调|挤|好看|密|清爽|层次|突出|美化|舒服|拉开|灰|暗|精致|刺眼|太|优化|重做|统一|设计|乱|干净/i,/视觉层次|对比度|审美|信息层级|字太小|太拥挤|过于拥挤/i],
 ['technical-writer',/README|教程|操作说明|说明书|入门|上手|指南|手册|帮助页|示例|文档|新同事|新手|新人|说明文|文档站|documentation/i,/写|补|给|整理|编|起草|撰|面向|完善|生成|更新|介绍|write/i,/安装手册|使用说明|上手指南|快速入门|接口手册|技术说明/i],
 ['brief-writer',/产品|管理层|用户需求|决策|团队|老板|竞品|干系人|汇报/i,/写|整理|提炼|总结|对标|梳理|简报|摘要|汇总|汇报/i,/决策摘要|产品简报|产品推演|需求简报|产品需求/i],
 ['researcher',/知识库|相关性|搜索|召回|查询|向量|检索|方案|索引|资料|方法|论文|文献|工具/i,/比较|对比|调研|资料|优化|提高|改进|评测|比较|选型|查阅|研究|收集|检索|召回|research/i,/混合搜索|向量检索|语义搜索|BM25|精排|召回率|知识库搜索/i],
 ['implement',/功能|接口|方法|函数|模块|脚本|[.](?:[cm]?[jt]sx?|py|go|rs|vue|svelte|css|java)\b/i,/新建|实现|写一个|修改|创建|开发|添加|新增|生成|修复|implement|build/i,/实现功能|开发接口|新增功能/i],
];
// Specific deliverables win over background vocabulary. Independent evidence
// (request verb + concrete object, or a named diagnostic) outranks one vague word.
export function intendedRole(text:string) {
  const clauses=text.split(/[。！？；;\n]/).filter(Boolean).slice(0,20);
  // Identify the requested output independently of its domain. In a compound
  // instruction the first deliverable owns the work; checks can support it.
  for (const part of text.split(/[，,。！？；;\n]|并(?:且|顺便)?(?=补|加|实现|提供|写)/).slice(0,24)) {
    const ask = part.replace(/^(?:那么|麻烦|请|帮忙|帮我|请你|希望你|再|现在|需要你|能不能|能否|顺便|可以)+/u,'');
    if (/^(?:列|给|拟|出|排|梳理|安排|制定|规划|拆|整理|提供).{0,26}(?:步骤|阶段|时间表|里程碑|路线图|排期|优先级|任务清单|工作计划)/u.test(ask)) return 'plan';
    if (/(?:比较|调研|整理|对比|收集|研究).{0,30}(?:优劣|优缺点|利弊|差异|方案对比|选型依据)/u.test(ask)) return 'researcher';
    if (/(?:代码|改动|提交|补丁|合并请求|PR).{0,9}(?:能过|可以合|能合|能不能合|可合|过得了)/i.test(ask)) return 'review';
    if (/(?:接口|函数|方法|脚本|API).{0,8}(?:新增|添加|增加|加入|支持|接入)|^(?:实现|新建|创建|修改).{0,12}(?:脚本|接口|函数|方法)/i.test(ask)) return 'implement';
    if (/(?:手机|小屏|窄窗|移动端|不同分辨率|缩放后).{0,18}(?:挤|遮挡|溢出|重叠|适配|折行|错位|裁切)/u.test(ask)) return 'frontend-ui';
  }
  const candidates=new Map<string,number>();
  for(const clause of clauses){
    for(const [role,object,action,diagnostic] of intents){
      const pair=object.test(clause)&&action.test(clause), diagnosticHit=diagnostic.test(clause);
      if(!pair&&!diagnosticHit)continue;
      candidates.set(role,Math.max(candidates.get(role)??0,Number(pair)+Number(diagnosticHit)));
    }
  }
  const ranked=[...candidates].sort((a,b)=>b[1]-a[1]);
  return ranked[0]?.[0];
}
