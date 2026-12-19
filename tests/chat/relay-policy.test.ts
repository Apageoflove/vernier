/** Local operator order never grants authority to move a task or spend money. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { relayOrder, relayDecision, type RelayTarget } from '../../src/chat/relay-policy.ts';

const order = ['channel/first', 'channel/second', 'channel/third'];
const configured = JSON.stringify({ version: 1, order });
const task = { current: order[0], context: 8000, output: 2000, tools: true, image: false, critical: false, api: 'openai-completions' };
const targets: RelayTarget[] = order.map(id => ({ id, served: id, context: 10000, output: 2000,
  tools: true, image: true, api: task.api, trusted: true, price: { prompt: 0, completion: 0 } }));
const byId = (id: string) => targets.find(target => target.id === id);

test('accept only a bounded unique operator order, never a second configuration language', () => {
  assert.deepEqual(relayOrder(configured), order);
  assert.deepEqual(relayOrder(), []);
  for (const invalid of ['{', 'null', '{}', configured.replace('1','2'), configured.replace('third','second'),
    configured.replace('third','..'), configured.replace('third','third\\n'), configured.replace('{','{"approve":true,'),
    JSON.stringify({ version: 1, order: Array(30).fill(order[0]) })]) assert.throws(() => relayOrder(invalid));
});

test('move only forward within the selected chain and never fall through to another provider', () => {
  assert.deepEqual(relayDecision(order, task, byId), { action: 'offer', id: order[1] });
  assert.equal(relayDecision(order, task, id => id === order[1] ? undefined : byId(id)).id, order[2]);
  for (const current of ['elsewhere',order[2]]) assert.equal(relayDecision(order, { ...task,current }, byId).action,'hold');
});

test('fail closed on unconfirmed identity, terms, data boundary, protocol and required capabilities', () => {
  for (const change of [{ served: undefined }, { trusted:false }, { price:null }, { price:{ prompt:-1,completion:0 } },
    { price:{ prompt:0,completion:NaN } }, { api:'other' }, { context:9999 }, { output:1999 }, { context:NaN },
    { tools:undefined }, { id:order[0] }]) {
    assert.equal(relayDecision(order, task, id => ({ ...byId(id)!, ...change })).action,'hold');
  }
  for (const context of [0,-1,NaN,Infinity]) assert.equal(relayDecision(order, { ...task,context }, byId).action,'hold');
  assert.equal(relayDecision(order, { ...task,image:true }, id => ({ ...byId(id)!,image:false })).action,'hold');
  assert.equal(relayDecision(order, { ...task,image:true }, byId).action,'confirm');
  assert.equal(relayDecision(order, { ...task,critical:true }, byId).action,'confirm');
});
