import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { classifyProbe, relayProbe } from './history-blind.ts';
import locked from './history-lock.json' with {type:'json'};
import { contracts, moduleIDs, type ModuleID } from './history-contracts.ts';

type Observation={id:string;expected:string;actual:string};
export type Evidence={
  id:ModuleID;phase:'before'|'after'|'current';loaded:string;current:string;
  loads:number;probe:string;peer:string|null;rules:string;
  observations:Observation[];
  result:{stage:string;expected:string;previous:string;actual:string};
};

// Keep historical generalization and the subsequently expanded gate separate.
// A later success cannot overwrite the first observation or earn a second vote.
export function frozenResults(id:ModuleID) {
  const entry=locked.sources[id];
  if(!('firstPass' in entry))return;
  const found:string[]=[],unresolved:string[]=[];
  for(const [key,[expected,before,after,current]] of Object.entries(entry.firstPass)){
    assert.ok([expected,before,after,current].every(s=>typeof s==='string'&&s.length>0));
    if(before!==expected && after===expected && current===expected)found.push(key);
    if(current!==expected)unresolved.push(key);
  }
  return {tested:Object.keys(entry.firstPass).length,found,unresolved};
}

// The two first-pass matrices came from the original six observations. Do not
// revise a miss when adding a rule. A new study needs its own frozen cohort.
export function validateInventory(){
  const records = Object.fromEntries(Object.entries(locked.sources)
    .flatMap(([id,entry])=>'firstPass' in entry ? [[id,entry.firstPass]] : []));
  assert.equal(createHash('sha256').update(JSON.stringify(records)).digest('hex'),
    'bd69cc3c4388ef1835182650a8316f530a541a380e8df5e07b0025b423159be2','first-pass record changed');
  assert.deepEqual(Object.keys(locked.sources).sort(),[...moduleIDs].sort());
  for(const id of moduleIDs){
    const entry=locked.sources[id];
    const rule=contracts[id];
    assert.equal(entry.group,rule.stage==='promoted'?'holdout':rule.stage);
    assert.equal(entry.group==='holdout','firstPass' in entry);
    assert.notEqual(rule.previous,rule.expected);
    if(entry.group==='holdout')assert.ok(frozenResults(id)!.tested>0);
  }
}

export function checkObservations(id:ModuleID, phase:Evidence['phase'], actual:Observation[]) {
  const src=locked.sources[id];
  if(!('firstPass' in src))return assert.deepEqual(actual,[]);
  const entries=Object.entries(src.firstPass);
  assert.equal(actual.length,entries.length);
  for(const [pos,[key,[expected,before,after,initial]]] of entries.entries()){
    const item=actual[pos]!;
    assert.equal(item.id,key);
    assert.equal(item.expected,expected);
    assert.equal(typeof item.actual,'string');
    assert.ok(item.actual.length>0);
    // Unconfirmed hypotheses remain observations. Their historic misses must
    // not become the required behaviour of future versions.
    if(phase==='current' && initial!==expected) continue;
    assert.equal(item.actual,phase==='before'?before:phase==='after'?after:expected,id+' '+key);
  }
}

export async function checkCurrentControls(id:ModuleID) {
  if(id==='errors')checkObservations(id,'current',
    classifyProbe((await import('../../src/chat/errors.ts')).classifyModelError));
  if(id==='relay-policy')checkObservations(id,'current',
    relayProbe((await import('../../src/chat/relay-policy.ts')).relayDecision));
}

export function scoreHistory(id:ModuleID, runs:readonly Evidence[], live:string, rules:string) {
  const src=locked.sources[id], contract=contracts[id];
  assert.match(live,/^[a-f0-9]{64}$/);
  assert.match(rules,/^[a-f0-9]{64}$/);
  assert.equal(runs.length,3);
  const phases=['before','after','current'] as const;
  const expected=[contract.previous,contract.expected,contract.expected];
  for(const [i,phase] of phases.entries()){
    const trial=runs[i]!;
    assert.equal(trial.phase,phase);
    assert.equal(trial.id,id);
    assert.equal(trial.loads,1);
    assert.equal(trial.loaded,i===2?live:src.sha256[i]);
    assert.equal(trial.peer,id==='checked-rows'&&i!==2?locked.sources['independent-check'].sha256[i]:null);
    assert.equal(trial.current,live);
    assert.equal(trial.rules,rules);
    assert.equal(trial.probe,locked.probe);
    assert.deepEqual(trial.result,{stage:contract.stage,previous:contract.previous,
      expected:contract.expected,actual:expected[i]},id+' '+phase+' did not reproduce the required outcome');
    checkObservations(id,phase,trial.observations);
  }
  return {id,stage:contract.stage,old:contract.previous,fixed:contract.expected,current:expected[2],
    firstPass:frozenResults(id)};
}
