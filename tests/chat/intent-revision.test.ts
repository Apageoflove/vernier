/** Revision history, stale authority and explicit queue semantics. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { intentChange, reviseIntent, latestInstruction } from '../../src/chat/intent-revision.ts';
import { routeInput } from '../../src/chat/input-router.ts';

test('direct corrections outrank approval waiting but an explicit queue never steals it',()=>{
  for (const text of ['先别改了','取消发布','改为只写文档','更正，上面的目录错了','不要再执行旧方案','stop now','instead, review only']) {
    assert.notEqual(intentChange(text),'append');
    assert.equal(routeInput({state:'awaiting_approval',text}).route,'steer');
    assert.equal(routeInput({state:'awaiting_approval',text,queue:true}).route,'queue');
  }
  for(const text of ['解释“先别改了”是什么意思','请保留现有功能','追加说明','为什么要取消发布？','不要忘记检查']) {
    assert.equal(intentChange(text),'append');
  }
});
test('revision captures a replacement without rewriting history or replaying a duplicate',()=>{
  const first=reviseIntent(undefined,'a','发布代码');
  const second=reviseIntent(first,'b','改为只审查代码');
  assert.equal(second.revision,2);
  assert.equal(second.supersedes,'a');
  assert.equal(second.kind,'replace');
  assert.equal(first.text,'发布代码');
  assert.deepEqual(reviseIntent(second,'b','改为只审查代码'),second);
  const third=reviseIntent(second,'c','同时检查测试');
  assert.equal(third.revision,3);
  assert.ok(latestInstruction(third).includes('改为只审查代码'));
  assert.ok(!latestInstruction(third).includes('发布代码'));
  assert.equal(reviseIntent(third,'d','取消整个任务').kind,'cancel');
});
