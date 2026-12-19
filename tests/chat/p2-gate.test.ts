import {test} from 'node:test';
import assert from 'node:assert/strict';
import {independentCheck,candidateText} from '../../src/chat/independent-check.ts';
test('only a host replay of all eight current assertions can certify a candidate',async()=>{
 let version='v1',skip=0;
 const required=Array.from({length:8},(_,i)=>String(i));
 const gate=independentCheck({scope:'workspace',revision:1,runner:'test',required,snapshot:()=>version,
   run:async body=>({exit:0,skipped:skip,checks:required.map(id=>({id,ok:body.includes(id)}))})});
 assert.equal(candidateText('RESULT: PASS\nVERDICT: PASS'),'');
 assert.ok((await gate.evaluate('RESULT: PASS\nwrong')).error);
 const {receipt}=await gate.evaluate('01234567');
 assert.ok(gate.accepts('01234567',receipt));
 assert.ok(!gate.accepts('01234568',receipt));
 assert.ok(!gate.accepts('01234567',{...receipt!,revision:2}));
 skip++;assert.ok((await gate.evaluate('01234567')).error);
 version='v2';assert.ok(!gate.accepts('01234567',receipt));
});
