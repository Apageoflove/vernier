import {test} from 'node:test';
import assert from 'node:assert/strict';
import {completeChild,visibleReport} from '../../src/chat/child-completion.ts';
test('control-only messages are empty, examples stay data',()=>{
 const raw=']<]minimax[>[<tool_call>\n]<]minimax[>[<invoke name="find">bad</invoke></tool_call>';
 assert.equal(visibleReport(raw),'');
 assert.equal(visibleReport('答'+raw),'答');
 assert.equal(visibleReport('`'+raw.replace('\n','')+'`'),'`'+raw.replace('\n','')+'`');
 assert.equal(visibleReport('RESULT: PASS\n'),'');
});
test('replay only exact boundaries for both kinds of missing seam',async()=>{
 const s='这是最后一条完整的内容。'.repeat(8)+'\nunfinished';
 let current='';
 const run=(parts:string[])=>completeChild({text:s,stop:'length'},'owner',{alive:()=>true,checkpoint:(_,t)=>current=t,read:()=>current,next:async()=>({text:parts.shift()!,stop:'stop'})});
 assert.equal((await run(['RESULT: PASS\n\n'+s.slice(-64)+'abc'])).text,s+'abc');
 assert.equal((await run(['abc',s.slice(-106)+'abc'])).text,s+'abc');
 await assert.rejects(run(['abc','invalid']));
});
