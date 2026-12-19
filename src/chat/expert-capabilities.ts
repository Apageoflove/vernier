/** Static inventory of shipped code. Live availability is shown where each capability is configured. */
export const embeddedExpertCapabilities = [
  { id: 'mcp-host', label: '通用 MCP 主机', activation: '在“插件与 MCP”里添加服务器后可用' },
  { id: 'delivery-evidence', label: '项目交付与验收', activation: '编程任务提到实现、修复、测试、交付等时自动附加' },
  { id: 'authoring-style', label: '自然写作', activation: '请求撰写、润色、改写时自动附加' },
] as const;

/** Short working instructions selected per submission. They confer no tools or permissions. */
export function expertContext(request: string, tracksWork: boolean) {
  const delivery = tracksWork && /实现|交付|重构|修复|测试|验收|上线|迁移|\b(?:implement|deliver|refactor|fix|test|deploy|migrate)\b/iu.test(request);
  const authoring = /撰写|润色|改写|去\s*AI\s*味|写(?:一份|一篇|封|文案|报告|邮件|总结)|\b(?:draft|rewrite|proofread|humanize|copyedit)\b/iu.test(request);
  return [
    ...(delivery ? [{ id: 'delivery-evidence', text: '明确本次交付及其验收条件。能够从仓库或材料核实的条件先核实，只有无法安全推断的关键决策才询问用户。结束时指出具体产物及核验结果，区分亲自验证、引用记录和仍待验证。委派结果须带可定位证据。' }] : []),
    ...(authoring ? [{ id: 'authoring-style', text: '按用途和读者写作。用具体事实、动作和判断，删掉空泛夸饰、模板式过渡和重复结论。仅编辑用户交付给你处理的文字。保留事实、数字、引用、代码和作者要保留的措辞。' }] : []),
  ];
}
