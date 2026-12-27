import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import lock from './history-lock.json' with {type:'json'};
import { checkObservations, checkCurrentControls, validateInventory, scoreHistory, frozenResults, type Evidence } from './history-scoring.ts';
import { checkModule, moduleIDs } from './history-contracts.ts';

// Native discovery runs against today's code, without Git, a paid model or access to user data.
for (const id of moduleIDs) {
  test('historical invariant: '+id,async()=>{
    const result=await checkModule(id,await import('../../src/chat/'+id+'.ts'));
    assert.equal(result.actual,result.expected,id);
    await checkCurrentControls(id);
  });
}

// Keep the scorer honest: even a correct failure text is not evidence for the wrong source.

test('the lock covers every contract and retains the first-pass miss',()=>{
  validateInventory();
  const probe=readFileSync(new URL('./history-blind.ts',import.meta.url),'utf8').replaceAll('\r\n','\n');
  assert.equal(createHash('sha256').update(probe).digest('hex'),lock.probe);
  assert.equal(frozenResults('errors')!.tested+frozenResults('relay-policy')!.tested,25);
  assert.equal(frozenResults('errors')!.found.length,2);
  assert.deepEqual(frozenResults('relay-policy')!.found,[]);
});

test('retain passing controls but permit later fixes to unconfirmed hypotheses',()=>{
  const rows=Object.entries(lock.sources.errors.firstPass)
    .map(([id,[expected,,,initial]])=>({id,expected,actual:initial}));
  checkObservations('errors','current',rows);
  const improved=rows.map(row=>({...row,actual:row.expected}));
  checkObservations('errors','current',improved);
  const regressed=improved.map(row=>row.id==='temporary'?{...row,actual:'quota'}:row);
  assert.throws(()=>checkObservations('errors','current',regressed),/temporary/);
  assert.throws(()=>checkObservations('errors','current',rows.slice(1)));
  assert.throws(()=>checkObservations('errors','before',improved));
});

test('fail closed on substituted, missing, duplicated or drifted observations',()=>{
  const id='verify-gate',live='c'.repeat(64),rules='b'.repeat(64);
  const phases=['before','after','current'] as const;
  const runs:Evidence[]=phases.map((phase,i)=>({
    id,phase,current:live,rules,probe:lock.probe,loads:1,peer:null,observations:[],
    loaded:i===2?live:lock.sources[id].sha256[i]!,
    result:{stage:'development',expected:'description',previous:'claim',actual:i===0?'claim':'description'},
  }));
  assert.equal(scoreHistory(id,runs,live,rules).old,'claim');
  const [bad,fixed,current]=runs;
  for(const broken of [runs.slice(1),[fixed,bad,current],[bad,fixed,fixed],[...runs,current],
    ...[{id:'errors' as const},{rules:live},{current:rules},{loaded:live},{loads:0},{loads:2},
        {probe:rules},{peer:rules},{result:fixed.result},{result:{...bad.result,actual:'timeout'}}]
        .map(change=>[{...bad,...change},fixed,current]),
    [bad,{...fixed,result:bad.result},current],[bad,fixed,{...current,result:bad.result}]]){
    assert.throws(()=>scoreHistory(id,broken,live,rules));
  }
});
