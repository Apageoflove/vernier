import {test} from 'node:test';
import assert from 'node:assert/strict';
import {complex,propose,payload,positions,files} from '../../presentation/graph-view.ts';
test('simple messages stay linear, dependency cues sequence work and writing adds verification',()=>{
 assert.equal(complex('修改这个文件中的函数名称'),false);
 assert.equal(complex('并行分析两个子系统，最后给出测试方案'),true);
 const items=propose('分析后端；检查前端；最后核对接口');
 assert.deepEqual(items[2]!.after,['t2']);
 items[0]!.role='writer';items[0]!.paths='src/a.ts， src/b.ts';
 const nodes=payload('目标',items);
 assert.equal(nodes.at(-1)?.verify,'t1');
 assert.deepEqual(nodes[0]!.allowedPaths,['src/a.ts','src/b.ts']);
 const layout=positions(nodes.map(n=>({...n,parents:n.verify?[n.verify]:n.after,phase:'queued',attempt:1})));
 assert.equal(layout.wires.length,3);
 assert.equal(layout.points.length,4);
 assert.ok(layout.points.every(p=>p.x>=0&&p.x+200<layout.width));
 assert.deepEqual(files('diff --git a/a b/a\n+++ b/a\n+x\ndiff --git a/b b/b\n--- a/b\n-y').map(f=>f.name),['a','b']);
});