import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runtimeTree,connectedRuns,traceRow,traceLinks,fileKey} from '../../presentation/graph-view.ts';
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

test('successful bursts collapse per owner and revisit opens only exact paths, preserving refusals and new calls',()=>{
 const items=Array.from({length:35},(_,i)=>({kind:'tool',name:'read',id:String(i),status:'done',args:{path:'src/'+i+'.ts'}}));
 const group=[{kind:'subagent',id:'review',childTurns:[...items,{kind:'tool',id:'reject',status:'denied'},{kind:'tool',id:'run',status:'running'}]}];
 const tree=runtimeTree([],group,[],{project:'E:/app',reveal:new Set(['src/3.ts'])});
 const points=tree.branches[0]!.points;
 assert.equal(points.length,5);
 assert.equal(points[2]!.id,'call/review/3');
 assert.equal(points[3]!.status,'denied');
 assert.equal(points[4]!.status,'running');
 const expanded=runtimeTree([],group,[],{expanded:new Set([points[1]!.id])}).branches[0]!.points;
 assert.equal(expanded.length,39);assert.equal(expanded[1]!.open,true);
});
test('only exact project-relative revisits link to the latest valid earlier round across managed checkouts',()=>{
 const row=(id:string,project:string,path:string)=>traceRow({id,conversationId:'c',blocks:[{kind:'subagent',childTurns:[{kind:'tool',name:'edit',args:{path}}]}]},project);
 const refs=traceLinks([row('a','E:\\app','E:\\app\\SRC\\x.ts'),row('b','E:/app','test/x.ts'),
   row('c','E:/wt','src/x.ts'),row('d','E:/app','../src/x.ts'),row('e','E:/app','src/x.ts')]);
 assert.deepEqual(refs.map(r=>r.map(m=>m.from)),[[],[],[0],[],[2]]);
 assert.equal(fileKey('/repo','/other/repo/path'),'');
 assert.notEqual(fileKey('/repo','a'),fileKey('/repo','A'));
});

test('a connected canvas preserves each session and draws only recorded merges, parents and file revisits',()=>{
 const make=(id:string,cid:string,branch='',state='',parentBranch:string|null='')=>({
   ...traceRow({id,conversationId:cid,blocks:[]},'E:/repo',branch,state),parentBranch,files:['src/file.ts']});
 const rows=[make('a','c'),make('b','d','feature','active'),make('x','e','fix','merged','feature'),
  make('y','d','feature','active'),{...make('z','c'),parent:'a'},make('lost','l','missing','merged',null)];
 const jobs=Array.from({length:13},(_,i)=>({kind:'tool',name:'read',id:String(i),status:'running'}));
 const active=runtimeTree([],jobs,[],{flow:true});
 const layout=connectedRuns(rows,traceLinks(rows),4,active,new Map([['b',active]]));
 const pairs=(type:string)=>layout.lines.filter(edge=>edge.kind===type).map(e=>[e.from,e.to]);
 assert.deepEqual(pairs('merge'),[['fix','feature']]);
 assert.deepEqual(pairs('sequence'),[['b','y'],['a','z']]);
 assert.deepEqual(pairs('parent'),[['a','z']]);
 assert.ok(pairs('revisit').some(([a,b])=>a==='y'&&b==='z'));
 assert.equal(layout.cards.filter(c=>c.tree).length,2);
 assert.equal(layout.cards.length,rows.length);
 for(const c of layout.cards){
   const next=layout.cards[c.index+1];
   assert.ok(!next||c.y+76<next.y);
   const nextTree=layout.cards.slice(c.index+1).find(row=>row.tree);
   for(const p of c.tree?.branches.flatMap(b=>b.points)??[]){
     assert.ok(c.dx+p.x>=c.x+256&&c.dx+p.x+218<=layout.width);
     assert.ok(c.dy+p.y>=0&&c.dy+p.y+76<(nextTree?.dy??layout.height));
   }
 }
 assert.ok(layout.lines.every(e=>!e.path.includes('NaN')));
 assert.equal(layout.cards[4]!.cy-layout.cards[3]!.cy,120);
 assert.equal(layout.cards[3]!.cy-layout.cards[2]!.cy,120);
 const map=connectedRuns(rows,traceLinks(rows),4,active,new Map(),true);
 assert.ok(map.height<layout.height&&map.branches.length===0);
 assert.equal(map.lines.length,layout.lines.length);
});

test('nested merge has a separate parent rail even if the parent finished earlier',()=>{
 const rows=['feature','nested'].map((branch,i)=>({...traceRow({id:branch,conversationId:branch,blocks:[]},'E:/repo',branch,i?'merged':'active'),parentBranch:i?'feature':''}));
 const result=connectedRuns(rows,traceLinks(rows),1,runtimeTree([],[],[]));
 assert.notEqual(result.cards[0]!.lane,result.cards[1]!.lane);
 assert.ok(result.lines.some(path=>path.kind==='merge'&&path.to==='feature'));
});
