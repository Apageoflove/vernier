import {test} from 'node:test';
import assert from 'node:assert/strict';
import {checkedRows,guardRows} from '../../src/chat/checked-rows.ts';
test('repairs cannot clobber independently accepted data and always recheck the new artifact',async()=>{
 let hash='v1';
 const host=checkedRows({scope:'fixture',revision:4,runner:'exact',size:3,snapshot:()=>hash,verify:(i,row)=>row===i});
 await assert.rejects(host.submit('RESULT: PASS',0));
 const one=await host.submit('[0,0,2]',0);
 assert.equal(one.receipt,undefined);
 assert.deepEqual(one.failed,['1']);
 const [a,b]=await Promise.allSettled([host.submit('[8,1,0]',1),host.submit('[0,1,2]',1)]);
 assert.equal(a.status,'fulfilled');assert.equal(b.status,'rejected');
 assert.equal(a.value.body,'[0,1,2]');
 assert.deepEqual(a.value.kept,[0,2]);
 assert(host.accepts(a.value.body,a.value.receipt));
 assert(!host.accepts('[8,1,0]',a.value.receipt));
 hash='v2';assert(!host.accepts(a.value.body,a.value.receipt));
 await assert.rejects(host.submit('[0,1,2]',2));
});

test('structure guard repairs only unambiguous complete matrices',async()=>{
 const expected=[[1],[2]];
 for(const raw of ['[1]\n[2]','[[1]]\n[[2]]','[[[1]],[[2]]]','[[1],[2]','[[1],[2],]','<tool_call>ignored</tool_call>\n[1]\n[2]','\x60\x60\x60json\n[[1],[2]]\n\x60\x60\x60']){
  assert.deepEqual(guardRows(raw,2,true),expected);
 }
 for(const bad of ['[1]','[1]\n[2]\n[3]','[1,2]','[[1],[2]] [[0],[0]]','[[1],[2','<tool_call>[[1],[2]]</tool_call>','[[1],null]','[[[1]],[2]]','[[[[1]]],[[[2]]]]']){
   assert.throws(()=>guardRows(bad,2,true));
 }
 const host=checkedRows({scope:'g',revision:1,runner:'exact',size:2,matrix:true,snapshot:()=>'a',verify:(i,x)=>JSON.stringify(x)===JSON.stringify(expected[i])});
 await assert.rejects(host.submit('[1]',0));
 const accepted=await host.submit('[1]\n[2]',0);
 assert.equal(accepted.body,'[[1],[2]]');
 assert.ok(host.accepts(accepted.body,accepted.receipt));
 assert.ok(!host.accepts('[[1],[0]]',accepted.receipt));
});
