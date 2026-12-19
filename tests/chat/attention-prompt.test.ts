// Exercise clause dependencies that reusing all numbers, paths and negative phrases can still violate.
import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPromptDraft } from '../../src/chat/prompt-draft.ts';
import { createPromptOptimizer, type PromptRuntime } from '../../src/chat/prompt-optimize.ts';

const counterexamples = {
  'approval and scope': [
    ['先出方案，确认后实施', '出方案并实施'],
    ['等我同意后再执行', '等同事同意后再执行'],
    ['只读日志，修改需审批', '读写日志，修改需审批'],
    ['经用户许可后，可导出备份', '经管理员许可后，可导出备份'],
    ['等待确认后，发布测试版', '等待确认后，发布正式版'],
    ['发送报告', '允许发送报告'],
    ['可以发布吗？', '可以发布吗。'],
    ['先征得同意。发布到测试环境。', '先征得同意。发布到生产环境。'],
    ['Deploy only with my approval.', 'Deploy only with their approval.'],
  ],
  'conditions and consequences': [
    ['如果测试通过，就上线，否则回滚', '如果测试通过，就回滚，否则上线'],
    ['若预算足够，执行迁移', '若时间足够，执行迁移'],
    ['除非我确认，否则只读', '我确认后只读'],
    ['只有验收合格才发布', '验收或发布'],
    ['测试通过时，提交报告', '测试失败时，提交报告'],
    ['If the build passes, upload. Otherwise wait.', 'If the build fails, upload. Otherwise wait.'],
    ['Wait unless the user agrees.', 'Wait until the user agrees.'],
  ],
  'negation binding': [
    ['生产环境不要重启，测试环境可以重启', '测试环境不要重启，生产环境可以重启'],
    ['甲组，不要发送。乙组，发送。', '乙组，不要发送。甲组，发送。'],
    ['对于草稿，禁止删除。', '对于原件，禁止删除。'],
    ['禁止删除图片、视频', '禁止删除图片、文档'],
    ['Admins must not upload files.', 'Guests must not upload files.'],
    ['甲负责检查，乙不得修改', '乙不得修改，甲负责检查'],
  ],
  'phase order': [
    ['先核对，再保存，最后发布', '先保存，再核对，最后发布'],
    ['先列计划。再写代码。', '再写代码。先列计划。'],
    ['备份完成后执行清理', '执行清理后备份完成'],
    ['迁移前备份', '迁移后备份'],
    ['第一阶段审查，第二阶段发布', '第一阶段发布，第二阶段审查'],
    ['第一步备份，第二步清理', '第一步清理，第二步备份'],
    ['1. 备份\n2. 清理', '1. 清理\n2. 备份'],
    ['Step 1: Review. Step 2: Execute.', 'Step 1: Execute. Step 2: Review.'],
    ['First inspect, then edit.', 'First edit, then inspect.'],
    ['Verify before publishing.', 'Verify after publishing.'],
  ],
};
for (const [category, examples] of Object.entries(counterexamples)) {
  test('draft guard rejects changes to ' + category, () => {
    for (const [before, after] of examples) {
      assert.equal(checkPromptDraft(before!, before!), null);
      assert.ok(checkPromptDraft(before!, after!), before + ' → ' + after);
      assert.ok(checkPromptDraft(after!, before!), after + ' → ' + before);
    }
  });
}

test('plain editing and unchanged prerequisite sentences remain available', () => {
  for (const [before, after] of [
    ['先出方案，确认后实施。', '请先出方案，确认后实施。'],
    ['描述问题。若验收通过，再发布。', '请详细描述问题。若验收通过，再发布。'],
    ['请重写摘要，不要外传。', '请逐项重写摘要，不要外传。'],
    ['概括后端日志', '请详细概括后端日志'],
    ['请分类别说明', '请按类别分别说明'],
    ['Explain the report.', 'Please explain the report in detail.'],
  ]) assert.equal(checkPromptDraft(before!, after!), null, after);
});

test('the isolated optimizer does not surface an unapproved branch or retry a rejected draft', async () => {
  const calls: Parameters<PromptRuntime['completeSimple']>[] = [];
  const runtime: PromptRuntime = {
    /** Return a complete but unsafe rewrite without dispatching a provider request. */
    async completeSimple(...args) {
      calls.push(args);
      return { stopReason: 'stop', content: [{ type: 'text', text: '出方案并实施' }], usage: { input: 12, output: 6 } };
    },
  };
  const optimize = createPromptOptimizer({
    get: id => ({ id, maxOutputTokens: 512, contextWindow: 8192 }),
    register: async () => ({}),
  }, { createRuntime: async () => runtime });
  const reply = await optimize({ modelId: 'offline/side', confirmBilling: true, text: '先出方案，确认后实施' });
  assert.equal(calls.length, 1);
  assert.equal(reply.text, null);
  assert.ok(reply.reason);
  assert.doesNotMatch(reply.reason, /出方案并实施/);
  assert.equal(reply.usage?.output, 6);
  const instruction = calls[0]![1].systemPrompt;
  assert.match(instruction, /许可|授权|审批/);
  assert.match(instruction, /条件从句|条件分支/);
  assert.match(instruction, /否定对象|否定范围/);
  assert.match(instruction, /阶段顺序|步骤顺序/);
});
