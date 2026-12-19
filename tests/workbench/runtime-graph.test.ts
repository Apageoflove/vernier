import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runtimeTree} from '../../presentation/graph-view.ts';
test('live topology keeps plan order separate from ownership and retains process state',()=>{
 const graph=runtimeTree([{text:'A',status:'completed'},{text:'B',status:'in_progress'}],[
  {id:'aa',kind:'subagent',agentType:'explore',modelId:'fixture',childTurns:[{kind:'text'},{kind:'tool',name:'read'}]},
  {id:'bb',kind:'tool',name:'powershell',status:'denied',result:'策略拒绝'},
  {id:'cc',kind:'tool',name:'background_shell',result:'bg1'}],[{id:'bg1',command:'fixture',status:'running'}]);
 const [plan,agents,tools,bg,procs]=graph.branches;
 assert.equal(plan!.count,'1/2');
 assert.equal(plan!.points[0]!.parent,plan!.points[1]!.parent);
 assert.equal(agents!.points.length,2);
 assert.equal(agents!.points[1]!.parent,agents!.points[0]!.id);
 assert.equal(tools!.points[0]!.info,'策略拒绝');
 assert.equal(bg!.points[0]!.info,'bg1');
 assert.equal(procs!.points[0]!.status,'running');
 assert.equal(runtimeTree([],[],[]).branches.length,0);
 for(const g of graph.branches)for(const p of g.points)assert.ok(p.x+200<=graph.width&&p.y+66<=graph.height);
});
