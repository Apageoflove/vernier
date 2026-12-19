import assert from 'node:assert/strict';
import {test} from 'node:test';
import {supportsAnswer} from '../../src/chat/answer-evidence.ts';
test('frequency cannot be inferred from a named inspector or an isolated check time',()=>{
 for(const q of ['How often are gauges calibrated?','校准频率是多少？','多久一次？']){
  assert.ok(!supportsAnswer(q,'The technician checked at 10:00.'));
  assert.ok(!supportsAnswer(q,'工程师负责校准。'));
  assert.ok(supportsAnswer(q,'每隔三周校验。'));
  assert.ok(supportsAnswer(q,'Inspect them weekly.'));
 }
 // Maintaining a target until an explicit stop condition is actionable without a fixed cadence.
 assert.ok(supportsAnswer('多久一次？','按需补充液体。'));
 assert.ok(supportsAnswer('How often should I top up the reservoir?', '保持液面在标记以上，直至泵停止。'));
 assert.ok(supportsAnswer('多久补充一次？','Maintain a stable level until the pump stops.'));
 for(const text of ['保持记录。','上次查验持续到四点。','The inspector is on site until noon.','Maintain the register. Wait until noon.'])
   assert.equal(supportsAnswer('How often should I inspect the pump?',text),false);
 assert.ok(supportsAnswer('谁审批修改？','A data steward approves revisions.'));
});