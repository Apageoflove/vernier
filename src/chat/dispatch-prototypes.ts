// Synthetic, generic requests. They are retrieval features only, never prompt or executable text.
// The index is built on first ambiguous intent. No model, disk cache, network or role bodies.
const prototypes:Record<string,string[]>={
  "architect": ["帮我梳理系统结构", "划清模块职责边界", "整理组件依赖关系", "给出分层设计思路", "梳理外部接口边界", "排查模块耦合问题", "简化整体架构方案", "画一张系统关系图", "明确子系统交互方式", "检查设计边界漏洞", "给出架构调整建议"],
  "plan": ["把需求拆成小任务", "按阶段安排开发顺序", "排一下本周工作", "列出任务先后依赖", "拆解项目里程碑", "给每项任务估时", "整理并行工作安排", "梳理关键交付节点", "帮我倒排上线计划", "列出每日执行清单"],
  "researcher": ["帮我查一下技术方案", "对比几种实现方式", "整理框架优缺点", "查查相关技术资料", "汇总社区常见问题", "看看方案适用场景", "对比同类工具能力", "整理关键技术选型", "找找最佳实践做法", "汇总已知风险问题", "梳理技术发展趋势"],
  "brief-writer": ["把结果写成领导简报", "提炼成三页汇报", "帮我总结项目进展", "整理成一页纸摘要", "突出关键风险事项", "把技术结论讲简单点", "写份管理层周报", "浓缩项目核心成果", "用老板能懂的话说明", "整理成决策汇报材料", "突出投入产出情况", "给领导做个工作摘要"],
  "technical-writer": ["写一份使用教程", "把操作步骤写清楚", "整理成新手入门文档", "补全功能说明文档", "把配置过程写明白", "写篇常见问题解答", "整理接口调用说明", "把发布流程写清楚", "完善故障排查手册", "把功能改动写进文档", "写清楚错误码处理方法", "整理成管理员手册"],
  "debug": ["帮我查清报错原因", "定位这个异常", "复现一下崩溃问题", "看看为何没生效", "排查偶发失败", "给我一份根因分析", "查下日志线索", "缩小问题范围", "解释这个奇怪现象", "找出偶发卡顿"],
  "review": ["帮我审下这次改动", "看看有没有遗漏", "检查逻辑是否合理", "给改动提点意见", "审阅这个补丁", "找找潜在回归", "看看实现是否稳妥", "帮忙把关代码质量", "汇总评审结论", "标出需要修改处", "检查边界处理"],
  "performance-analyst": ["帮我做性能剖析", "找出耗时瓶颈", "分析资源占用", "看看哪里最慢", "定位内存增长点", "给我份性能报告", "对比优化前后", "优化这次卡顿", "排查高负载表现", "分析响应延迟"],
  "security-auditor": ["审计隐私风险", "检查权限配置", "找找敏感信息泄露", "审下数据访问范围", "排查越权可能", "给我安全结论", "检查日志是否过度", "评估身份认证", "看看凭据保管", "核对数据最小化", "梳理敏感数据流向", "标出权限隐患"],
  "test-writer": ["帮我补自动化测试", "给这个功能写用例", "补齐边界场景", "覆盖异常分支", "加个回归测试", "生成测试场景", "验证失败场景", "补测并发情况", "写份测试计划", "检查测试覆盖", "模拟用户操作", "完善验收用例"],
  "frontend-ui": ["点开菜单收起侧栏", "按钮加个悬停提示", "弹窗支持拖动位置", "切换标签保留状态", "表单提交后禁用按钮", "列表支持批量勾选", "点击头像弹出菜单", "滚动到底自动加载", "禁用状态加灰色反馈", "搜索框回车就查询", "收藏按钮加个提示", "双击图片可以放大"],
  "visual-designer": ["整体换成深色配色", "把留白再放宽一点", "标题字号调大一些", "按钮改成圆角样式", "图标统一线性风格", "卡片阴影再淡一点", "背景用柔和渐变", "文字颜色浅一些", "菜单高亮更醒目", "边框细一点更清爽", "页面布局左右对齐", "插画风格统一些"],
  "implement": ["把收藏功能做出来", "加个搜索结果筛选", "支持上传图片预览", "让表格能按列排序", "加个暗黑模式切换", "消息来时自动提醒", "把表单改成动态校验", "接入账号快捷登录", "新增批量删除功能", "保存后自动同步内容", "生成一份操作记录", "让评论支持回复"],
  "explore": ["帮忙找找按钮在哪", "定位弹窗的触发处", "查登录页对应文件", "看看请求从哪发出", "找找样式定义在哪", "搜索结果在哪处理", "查一下路由跳转处", "看看数据从哪读取", "定位缓存清空逻辑", "找找校验规则位置", "查按钮绑定的事件", "看看错误提示来源"],
  "refactorer": ["整理重复组件结构", "拆分过长函数逻辑", "重命名混乱变量名", "简化嵌套判断逻辑", "合并相似校验逻辑", "抽离公共加载状态", "拆开混杂的处理流程", "整理杂乱样式声明", "统一错误处理方式", "去掉重复的状态判断", "把配置项集中管理", "精简重复的数据转换"],
  "verify": ["核对验收截图", "发份验收记录", "把测试结果贴出来", "确认功能是否达标", "补上验收凭证", "检查交付效果", "核对实际表现", "整理验收清单", "说明问题是否修复"],
  "maintainer": ["更新依赖版本清单", "确认依赖是否过期", "整理版本变更说明", "升级冲突的组件", "核对依赖兼容情况", "锁定稳定版本", "清理无用依赖包", "补充版本发布记录", "检查依赖安全告警", "对齐上下游版本", "修复依赖冲突", "整理升级步骤"],
  "orchestrator": ["把任务分开并行", "安排成员先后开工", "统一汇总处理结果", "按顺序派发子任务", "协调多人同时处理", "把阻塞环节拆开", "汇总各方进度", "调开任务执行顺序", "分派各项待办", "合并分段处理结果", "同步任务交接状态", "统筹验收反馈"],
  "logic-analyst": ["找出判断反例", "检查条件是否矛盾", "推敲流程漏洞", "验证边界情况", "列出可能出错分支", "核对判断依据", "测试错误组合", "排查循环判断", "比较两种处理结果", "补充遗漏分支", "模拟意外输入"],
  "docs": ["同步修改说明", "更新功能使用说明", "补充步骤示例", "整理变更记录", "修订说明内容", "补充注意事项", "校对图文对应内容", "完善上手指南", "补齐问题处理办法", "更新帮助文档", "记录配置调整原因", "核对文档措辞"],
  "none": ["替我转述一下", "帮我换个说法", "这段话说直白点", "简单总结一下", "把原意保留住", "别照着原文念", "帮我润色两句", "稍微改短一些", "删掉多余的话", "留下核心意思", "把这句翻成英文", "翻成口语表达", "翻译成白话", "换成中文说法", "先停一下别做", "暂时不用继续", "暂停当前操作", "先别往下弄了", "等会儿再继续", "先放着别处理", "改几个字就行", "把后半句删了", "加上两个字", "换个称呼就行", "后面加个句号", "别改整体意思", "这是什么意思", "简单答我一句", "跟我聊会儿天", "随便说点啥"],
};
const features=(value:string)=>{
  const s=Array.from(value.toLowerCase().replace(/[^\p{L}\p{N}]/gu,'').slice(0,800));
  const keys=new Set<string>();
  for(let i=0;i<s.length;i++)for(let n=1;n<=3&&i+n<=s.length;n++)keys.add(s.slice(i,i+n).join(''));
  return keys;
};
function build(){
  const docs=Object.entries(prototypes).flatMap(([role,items])=>items.map(s=>({role,terms:features(s)})));
  const df=new Map<string,number>();
  for(const doc of docs)for(const t of doc.terms)df.set(t,(df.get(t)??0)+1);
  const weights=new Map([...df].map(([k,f])=>[k,(k.length===1?.26:k.length===2?1:1.18)*Math.log(1+docs.length/(1+f))]));
  function norm(terms:Set<string>){
    let n=0;for(const t of terms)n+=weights.get(t)??0;
    return Math.sqrt(n)||1;
  }
  return {docs:docs.map(row=>({...row,scale:norm(row.terms)})),weights,norm};
}
let index:ReturnType<typeof build>|undefined;
export function intentNeighbour(text:string) {
  if(text.trim().length<4||text.length>480)return null;
  const {docs,weights,norm}=index??=build();
  const query=features(text),length=norm(query);
  const scores=new Map<string,number[]>();
  for(const {role,terms,scale} of docs){
    let dot=0,overlap=0;
    for(const t of terms)if(query.has(t)){
      dot+=weights.get(t)??0;
      if(t.length>1)overlap++;
    }
    if(!overlap)continue;
    const group=scores.get(role)??[];
    group.push(dot/(scale*length));scores.set(role,group);
  }
  // The next two matches stabilize a single near duplicate. Reject narrow margins.
  const ranked=[...scores].map(([role,values])=>{
    const [a=0,b=0,c=0]=values.sort((l,r)=>r-l);
    return {role,score:.7*a+.2*b+.1*c};
  }).sort((a,b)=>b.score-a.score);
  const top=ranked[0];
  if(!top)return null;
  const margin=top.score-(ranked[1]?.score??0);
  return top.score>=.22&&margin>=.075?{...top,margin}:null;
}
