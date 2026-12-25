import test from 'node:test';
import assert from 'node:assert/strict';
import {sketch, transferEvidence} from '../../src/chat/adaptive-evidence.ts';

const query='核对订单折扣和结算总额';
const row=(text:string,pass=1)=>({...sketch(text,'project'),pass,rework:0,severe:0,attempts:1});
test('task families ignore formatting and numbers without saving text or sharing feature keys',()=>{
  const a=sketch('Order ID 110  整理','project');
  assert.equal(a.family,sketch(' order id 321 整理 ','project').family);
  assert.notEqual(a.family,sketch('order id 321 整理','other').family);
  assert.doesNotMatch(JSON.stringify(a),/order|整理|110|project/i);
  assert.ok(sketch('a中国b文'.repeat(50000),'p').terms.length<=128);
});
test('exclude the query and prefer related evidence over unrelated tasks in the same domain',()=>{
  const target=sketch(query,'project');
  const related=['订单折扣结算异常','重算订单折扣和税率','订单折扣金额核对'];
  const distant=['修订颜色样式','迁移身份服务','解决内存泄漏'];
  const high=transferEvidence(target,[row(query,0),...related.map(t=>row(t)),...distant.map(t=>row(t,0))]);
  const low=transferEvidence(target,[...related.map(t=>row(t,0)),...distant.map(t=>row(t))]);
  assert.equal(high.distinct,6);
  assert.ok(high.success>low.success);
  assert.ok(high.information<high.distinct);
  assert.deepEqual(transferEvidence(target,[row(query)]),transferEvidence(target,[]));
  assert.ok(transferEvidence(target,Array.from({length:50},(_,i)=>row('different '+String.fromCharCode(65+i)))).information<=2);
});
test('one family has at most one vote and incomplete evidence cannot become a pass',()=>{
  const target=sketch(query,'project'),one=row('检查订单折扣和结算');
  const a=transferEvidence(target,[one]);
  assert.deepEqual(a,transferEvidence(target,[{...one,attempts:900,pass:900}]));
  assert.ok(transferEvidence(target,[{...one,attempts:2}]).success<a.success);
  assert.throws(()=>transferEvidence(target,[{...one,attempts:0}]));
});
