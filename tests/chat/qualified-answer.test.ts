import {test} from 'node:test';
import assert from 'node:assert/strict';
import {supportsAnswer as supports} from '../../src/chat/answer-evidence.ts';
test('discriminate modifiers, duration and counts without rejecting short replies',()=>{
 assert.ok(!supports('Where is the north locker?','The south locker is in the lobby.'));
 assert.ok(supports('Where is the north locker?','It is in the lobby.'));
 assert.ok(!supports('儿童票价格是多少？','团体票价格为十元。'));
 assert.ok(supports('儿童票价格是多少？','儿童票的价格为十元。'));
 assert.ok(!supports('校对需要多少时间？','校对需要两个人。'));
 assert.ok(supports('校对需要多少时间？','一般需要两小时。'));
});
