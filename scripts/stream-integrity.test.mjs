import test from 'node:test';
import assert from 'node:assert/strict';
import {createTranslator} from '../src/chat/engine-stream.ts';

function setup() {
  const blocks = new Map();
  const sink = { get: id => blocks.get(id), ids: () => [...blocks.keys()],
    upsert: b => blocks.set(b.id, b), delta: (id, s) => blocks.get(id).text += s,
    touch() {}, toolStart() {}, toolEnd() {} };
  const t = createTranslator({ sink: () => sink, isDenied: () => false, isSkipped: id => /^\d+$/.test(id), onToolEnd() {}, onAssistantEnd() {} });
  return {blocks, emit: event => t.handle(event)};
}

test('a shell skip cannot replace delivered bytes or accept late progress', () => {
  const {blocks, emit} = setup();
  for (let i=0; i<1000; i++) {
    const toolCallId = String(i);
    const send = (type, data) => emit({ type: 'tool_execution_'+type, toolCallId, ...data });
    send('start', {toolName: 'powershell'});
    send('update', {partialResult: '保留🌲'+i});
    send('end', {isError: true, result: '命令被用户跳过，进程树已终止，以上是跳过前已有的输出。'});
    send('update', {partialResult: 'late'});
    const b = blocks.get('tool:'+i);
    assert.equal(b.status, 'error');
    assert.ok(b.result.startsWith('保留🌲'+i+'\n\n命令被用户跳过'));
    assert.ok(!b.result.includes('late'));
  }
});

test('a failed non-shell action never promotes a preview to a result', () => {
  const {blocks, emit} = setup();
  emit({type:'tool_execution_start', toolCallId:'a', toolName:'write'});
  emit({type:'tool_execution_update', toolCallId:'a', partialResult:'preview'});
  emit({type:'tool_execution_end', toolCallId:'a', isError:true, result:'failed'});
  assert.equal(blocks.get('tool:a').result,'failed');
});

test('incomplete terminal snapshots preserve longer streamed prefixes without duplicating Unicode', () => {
  const {blocks, emit} = setup();
  const text = '长段🌲内容\n'.repeat(32768);
  emit({type:'message_start', message:{role:'assistant'}});
  const update = e => emit({type:'message_update',assistantMessageEvent:{contentIndex:0,...e}});
  for (let i=0; i<text.length; i+=127) update({type:'text_delta',delta:text.slice(i,i+127)});
  update({type:'text_end',content:''});
  emit({type:'message_end',message:{role:'assistant',stopReason:'length',content:[{type:'text',text:'长段'}]}});
  const first = [...blocks.values()][0].text;
  assert.equal(first.length, text.length);
  assert.ok(first === text);
});

test('a final correction is authoritative, hidden reasoning never becomes public text', () => {
  const {blocks, emit} = setup();
  emit({type:'message_start',message:{role:'assistant'}});
  emit({type:'message_update',assistantMessageEvent:{type:'text_delta',contentIndex:1,delta:'obsolete'}});
  emit({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'thinking',thinking:'private'},{type:'text',text:'ok'}]}});
  assert.deepEqual([...blocks.values()].map(b=>b.text).sort(),['','ok']);
});
