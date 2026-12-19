import {test} from 'node:test';
import assert from 'node:assert/strict';
import {supportsAnswer} from '../src/chat/answer-evidence.ts';

test('cross-language evidence distinguishes a requested value from a topic', () => {
  for (const [query, present, absent] of [
    ['许可证能用多久？','The licence is valid for two years.','许可证由管理员签发。'],
    ['Who reviews invoices?', '财务主管审核。', 'Invoices are due on Fridays.'],
    ['培训室有多少座位？','It has twelve seats.','培训室在楼上。'],
    ['Where are the receipts?', '票据放在资料柜。', 'Receipts expire after 30 days.'],
    ['课程价格是多少？', 'The course is free.', 'The course takes 45 minutes.'],
    ['When is sign-up open?', '周六上午开放。','Sign-up is free.'],
    ['备份占用多少空间？','The snapshot is 2 GiB.', '备份保留七天。'],
    ['How long is the pass valid?', '有效期三天。','How long is it valid?'],
  ]) {
    assert.equal(supportsAnswer(query,present),true,query);
    assert.equal(supportsAnswer(query,absent),false,query);
  }
  assert.ok(supportsAnswer('比较两个版本','只有概述'));
  assert.ok(supportsAnswer('What happens when the client retries?', '请求只处理一次。'));
});
