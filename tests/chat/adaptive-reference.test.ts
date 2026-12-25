import assert from 'node:assert/strict';
import {test} from 'node:test';
import {validatePolicy,chooseReference} from '../../src/chat/adaptive-reference.ts';
const bank=Array.from({length:36},(_,i)=>({family:'train-'+i,scores:[Number(i%3===0),1]}));
const verdicts=(wins:number,losses:number)=>bank.map((_,i)=>({family:'hold-'+i,
  dynamic:Number(i<wins),fixed:Number(i>=wins&&i<wins+losses),severe:false}));
const fit=()=>chooseReference(['m1','m2'],bank);
test('a reference is chosen only from complete independent training families',()=>{
  assert.equal(fit().reference,'m2');
  assert.throws(()=>chooseReference(['m1','m1'],bank));
  assert.throws(()=>chooseReference(['m1','m2'],[...bank,bank[0]!]));
  assert.throws(()=>chooseReference(['m1','m2'],[{family:'r',scores:[0,NaN]}]));
  assert.throws(()=>validatePolicy(fit(),[{...verdicts(1,0)[0]!,family:'train-1'}]));
});
test('exact paired evidence rejects noise, ties, severe defects and incomplete trials',()=>{
  const assess=(w:number,l:number)=>validatePolicy(fit(),verdicts(w,l));
  assert.equal(assess(0,0).dynamic,false);assert.equal(assess(4,0).dynamic,false);
  assert.equal(assess(5,0).dynamic,true);assert.equal(assess(2,12).dynamic,false);
  assert.ok(Math.abs(assess(5,1).tail-7/64)<1e-12);
  assert.equal(validatePolicy(fit(),verdicts(9,0).slice(0,9)).dynamic,false);
  const rows=verdicts(14,0);rows[1]!.severe=true;
  assert.equal(validatePolicy(fit(),rows).dynamic,false);
  assert.throws(()=>validatePolicy(fit(),[...rows,rows[0]!]));
  assert.throws(()=>validatePolicy(fit(),[{...rows[1]!,dynamic:Infinity}]));
});
