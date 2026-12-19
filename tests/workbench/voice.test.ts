import {test} from 'node:test';
import assert from 'node:assert/strict';
import {cleanSpeech,previewParts} from '../../presentation/voice.ts';
import {ComposerDocument} from '../../presentation/composer-document.ts';
test('remove isolated fillers, protect regular clauses, quoted words, numbers and paths',()=>{
  const clean=(s:string)=>cleanSpeech(s,'派森=Python\nwork tree=Worktree\n诶屁爱=API');
  assert.equal(clean('嗯，呃，那个，就是说，然后呢，帮我，帮我运行派森3.12。。'),'帮我运行 Python3.12。');
  assert.equal(clean('那个按钮啊，保留“嗯，啊”与 https://demo.cn/a?q=3'),'那个按钮啊，保留“嗯，啊”与 https://demo.cn/a?q=3');
  assert.equal(clean('我我我检查work tree的诶屁爱'),'我检查 Worktree 的 API');
  assert.equal(clean('这是那个文件，然后呢？'),'这是那个文件，然后呢？');
  assert.equal(clean('啊，'),'');
});
test('hypotheses never mutate the current draft, each sentence is undoable',()=>{
  const doc=new ComposerDocument('@林\n开始/结束');
  doc.fromNative(5);
  assert.deepEqual(previewParts(doc.text,5,'请'),['@林\n开始','请','/结束']);
  assert.equal(doc.text,'@林\n开始/结束');
  doc.replace('请检查');doc.commit();
  assert.deepEqual(doc.nativeRange(),[8,8]);assert.equal(doc.text,'@林\n开始请检查/结束');
  assert.ok(doc.history(-1));assert.equal(doc.text,'@林\n开始/结束');
  assert.ok(doc.history(1));assert.equal(doc.text,'@林\n开始请检查/结束');
});
