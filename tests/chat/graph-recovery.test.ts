import {test} from 'node:test';
import assert from 'node:assert/strict';
import {taskGraphs,graphObservation} from '../../src/chat/supervisor-graph.ts';
test('restart fences old UI actions once without replaying paid or written work',()=>{
 let state:any={id:'g',conversationId:'c',revision:6,nodes:[{phase:'running',paused:true,runId:'receipt'},{phase:'queued'},{phase:'paused'}]};
 let count=0;
 const graphs=taskGraphs({store:{getState:()=>structuredClone(state),setState:(_,v)=>{state=structuredClone(v);count++;}},check(){throw Error('unexpected')},notify(){throw Error('recursive')},execute(){throw Error('replayed')}});
 assert.equal(graphs.read('c')?.revision,7);
 assert.equal(graphs.read('c')?.revision,7);
 assert.equal(count,1);assert.equal(state.nodes[0].phase,'interrupted');assert.equal(state.nodes[0].runId,'receipt');
 assert.ok(state.nodes[1].suspended);assert.ok(!state.nodes[2].suspended);
});
test('scoped observation accepts bounded reads without allowing write switches',()=>{
 for(const s of ['Get-Content -LiteralPath src/a.ts -Tail 50',"Select-String -SimpleMatch -Pattern 'hello' -LiteralPath 'src/a b.ts'","Get-FileHash -LiteralPath 资料.md"])assert.ok(graphObservation('powershell',s),s);
 for(const s of ['rg --no-config -F -- flag src/index.ts','head -n 5 ./source/a','ls -la -- docs'])assert.ok(graphObservation('bash',s),s);
 for(const s of ['rg --pre x','cat > file','Get-Content -LiteralPath ../x -Tail 2','head -n 1 --help','Get-FileHash -LiteralPath env:PATH','rg --no-config -F -- a src | tee x','Test-Path /abs','Get-Item \x60x'])for(const tool of ['powershell','bash'])assert.ok(!graphObservation(tool,s),s);
});
