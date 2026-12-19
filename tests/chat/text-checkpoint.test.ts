import assert from 'node:assert/strict';
import test from 'node:test';
import { textPoint,checkedPrefix,textSeam } from '../../src/chat/text-checkpoint.ts';
import type { Turn } from '../../src/chat/types.ts';

test('all code-point cuts preserve whitespace, partial strings, CRLF and fenced code',()=>{
  const source=Array.from('~~~tsx\r\n'+('const π = <span title="🌠">测\\试</span>;\r\n').repeat(45)+'~~~');
  for(let i=0;i<source.length;i++){
    const prefix=source.slice(0,i).join('');
    const chunk=source.slice(Math.max(i-64,0)).join('');
    assert.equal(textSeam(prefix).append(chunk),source.join(''));
  }
});

test('no speculative merge for echo, malformed encoding, nonprogress or altered anchor',()=>{
  const body='return ('+'abcdefghijklmnopqrstuvwxyz'.repeat(5);
  const a=body.slice(-64);
  for(const reply of ['',a,a+'   ',a+a+'tail',a+'\udc00',' '+a+'x',a+body])assert.equal(textSeam(body).append(reply),undefined);
});

test('a deserialized cursor admits only the original visible answer, source, owner and model',()=>{
  const turn={conversationId:'a',id:'b',userText:'a secret',messages:[{text:'a secret'}],attachments:[],
    blocks:[{id:'x',kind:'text',text:'private draft'}]} as unknown as Turn;
  const point=JSON.parse(JSON.stringify(textPoint(turn,'project','m',1)));
  assert.doesNotMatch(JSON.stringify(point),/secret|private/);
  assert.equal(checkedPrefix(point,turn,'project','m'),'private draft');
  for(const [p,m] of [['p','m'],['project','other']] as const)
    assert.equal(checkedPrefix(point,turn,p,m),undefined);
  for(const patch of [{conversationId:'2'},{messages:[]},{userText:'edited'},{blocks:[]},{blocks:[...turn.blocks,{kind:'tool'}]}])
    assert.equal(checkedPrefix(point,{...turn,...patch} as Turn,'project','m'),undefined);
});
