// Offline projections used by the thread, evidence pane and change navigator.
import test from 'node:test';
import assert from 'node:assert/strict';
import { patchPreview, countPatch, groups, flowFacts, todoDiff, publicThought, argSummary } from '../../presentation/chat-model.ts';

test('patch line numbers distinguish file headers from identical content inside a hunk', () => {
  const patch = '--- a\n+++ b\n@@ -3,2 +6,2 @@\n a\n--- old\n+++ new';
  assert.deepEqual(countPatch({patch}), {add:1,del:1});
  assert.deepEqual(patchPreview({patch},{mini:true}).rows.map(r=>[r.a,r.b,r.text]), [[3,6,'a'],[4,'','-- old'],['',7,'++ new']]);
  assert.equal(patchPreview({after:'a\nb',truncated:true},{max:1}).hidden,1);
  assert.equal(patchPreview({previewState:'binary',after:'secret'}).rows.length,0);
});
test('process grouping keeps failures visible and protects private thinking', () => {
  const blocks=[{id:'a',kind:'thinking',text:'hidden'},{id:'b',kind:'tool',status:'done'},{id:'c',kind:'tool',status:'denied'}];
  assert.equal(groups(blocks,true).length,3);
  const done=groups(blocks,false);
  assert.deepEqual(done.map(g=>g.blocks.map(b=>b.id)),[['a','b'],['c']]);
  assert.equal(done[0].label,'过程 · 1 次工具调用');
  assert.equal(publicThought(blocks[0],true),'模型正在推理…');
  assert.equal(publicThought({...blocks[0],id:'thinking:summary:1',text:'  公开  '},false),'  公开  ');
  assert.equal(argSummary({pattern:'a',path:'b'}),'a b');
});
test('turn facts report pending approval, context, and distinct files without leaking arguments', () => {
  const items=[{id:'a',status:'in_progress',text:'核对'}];
  assert.deepEqual(todoDiff([{id:'a',text:'旧步骤'},{text:'删除'}],items),[['旧步骤','核对'],['删除',null]]);
  const blocks=[{kind:'todo',items},{kind:'approval',decision:'pending'},{kind:'tool',name:'read',args:'private',status:'running'},
    ...[1,2].map(i=>({id:String(i),kind:'change',change:{path:'p'}}))];
  const flow=flowFacts({status:'running',blocks,usage:{contextTokens:42,contextWindow:80}});
  assert.match(flow.title,/待审批 1.*核对.*0\/1.*read.*1 个文件.*上下文 42\/80/);
  assert.doesNotMatch(JSON.stringify(flow),/private/);
  assert.equal(flowFacts({status:'done',blocks:[]}),null);
});
