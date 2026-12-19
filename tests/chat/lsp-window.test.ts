import {test} from 'node:test';
import assert from 'node:assert/strict';
import {diagnosticWindow} from '../../src/chat/native-lsp.ts';
test('a diagnostic page cannot hide the last actual edit failure behind hints',()=>{
 const hints=Array.from({length:220},(_,i)=>({message:'hint '+i,severity:4}));
 const sample=diagnosticWindow([...hints,{severity:1,message:'missing argument'},{severity:1,message:'bad call'}]);
 assert.equal(sample.length,200);assert.deepEqual(sample.slice(0,3).map(x=>x.message),['missing argument','bad call','hint 0']);
 assert.equal(hints.length,220);assert.throws(()=>diagnosticWindow([{}]));
});
