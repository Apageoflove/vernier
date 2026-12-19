/** A pointer grants a page within the current outgoing history, never a global digest lookup. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { observationReader } from '../../src/chat/observation-reader.ts';
import { applyAttentionWindow } from '../../src/chat/attention-window.ts';

test('only live folded evidence can be paged, with revalidation on every access',()=>{
  const messages=[{role:'toolResult',toolCallId:'a',content:[{type:'text',text:'x'.repeat(12000)}]}];
  let live=true;
  const view=applyAttentionWindow(messages,{conversationId:'c',recentToolResults:0,maxTextBytes:1024});
  const reader=observationReader('c',()=>live);
  const sha256=view.pointers[0].sha256;
  assert.throws(()=>reader.read({sha256}));
  reader.bind(view.pointers,messages);
  assert.equal(reader.read({sha256}).text.length,4096);
  assert.equal(reader.read({sha256,offset:11999}).text,'x');
  assert.throws(()=>reader.read({sha256,offset:-1}));
  assert.throws(()=>reader.read({sha256:'a'.repeat(64)}));
  live=false;
  assert.throws(()=>reader.read({sha256}));
  live=true;
  messages[0].content[0].text='z'.repeat(12000);
  assert.throws(()=>reader.read({sha256}));
  reader.bind([],[]);
  assert.throws(()=>reader.read({sha256}));
});
