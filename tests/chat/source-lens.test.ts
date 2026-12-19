import assert from 'node:assert/strict';
import test from 'node:test';
import {sourceLens} from '../../src/chat/source-lens.ts';
import {applyAttentionWindow,readMaskedObservation} from '../../src/chat/attention-window.ts';
import {supportsAnswer} from '../../src/chat/answer-evidence.ts';
test('authorized source only, offset, incomplete read, parser error and rejection',()=>{
 assert.match(sourceLens('foo.ts','\n'.repeat(25)+'export function run(x:string){}',8),/run@33/);
 assert.match(sourceLens('foo.ts','const x = ;',1,true),/未通过/);
 assert.equal(sourceLens('foo.ts','const x = ;'), '');
 assert.equal(sourceLens('.env','const x = 1;',1,true),'');
});
test('folded results preserve reversible original and isolate other sessions',()=>{
 const text='Error: a\n'.repeat(2500);
 const messages=[{role:'toolResult',toolCallId:'a',content:[{type:'text',text}]}];
 const view=applyAttentionWindow(messages,{conversationId:'a',recentToolResults:0,facts:true});
 assert.match(view.messages[0]!.content[0]!.text,/诊断标记 2500/);
 assert.equal(readMaskedObservation(view.pointers[0]!,{conversationId:'a',messages}),text);
 assert.equal(readMaskedObservation(view.pointers[0]!,{conversationId:'b',messages}),null);
});
test('exclude unrelated numbers',()=>{
 assert.equal(supportsAnswer('检修要几个人？','每隔三周检查一次。'),false);
 assert.equal(supportsAnswer('检修要几个人？','需要两个人。'),true);
 assert.equal(supportsAnswer('压缩包预计多大？','Signed by release coordinator.'),false);
});
