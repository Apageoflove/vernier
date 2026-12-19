import test from 'node:test';
import assert from 'node:assert/strict';
import {supportsAnswer} from '../../src/chat/answer-evidence.ts';
test('unit agreement alone cannot substitute another subject or qualifier',()=>{
 assert.ok(!supportsAnswer('How often are covers washed?','The bearings are checked weekly.'));
 assert.ok(!supportsAnswer('How much is a spare card?','A replacement card costs six dollars.'));
 assert.ok(!supportsAnswer('客户订单保留多久？','供应商清单保留三年。'));
 assert.ok(supportsAnswer('Which document is required?','出示驾驶证。'));
 assert.ok(supportsAnswer('How much is a ticket?','每张门票五十元。'));
 assert.ok(supportsAnswer('How often are badges checked?','Every visitor badge is checked daily.'));
});

test('a short answer can borrow its subject but must still answer the requested attribute',()=>{
 for(const a of ['Twice a month.','Keep them clean daily.','They are washed every Wednesday.','It is checked every Sunday.'])
   assert.ok(supportsAnswer('How often are brushes cleaned?',a),a);
 assert.ok(!supportsAnswer('How often are brushes cleaned?','The pipes are washed every Wednesday.'));
 assert.ok(!supportsAnswer('How often are brushes cleaned?','Last Sunday.'));
 assert.ok(supportsAnswer('工单保留多久？','最多保留三周。'));
 assert.ok(supportsAnswer('车票多少钱？','十元。'));
 assert.ok(supportsAnswer('How many workers?','Three technicians share one telescope.'));
 assert.ok(!supportsAnswer('How many workers?','Three telescopes are in the lab.'));
});
