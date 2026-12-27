#!/usr/bin/env node
// No checkout or arbitrary test command. The committed lock names exact historical blobs.
import { strict as assert } from 'node:assert';
import { realpathSync } from 'node:fs';
import { moduleIDs } from '../tests/eval/history-contracts.ts';
import { scoreHistory, validateInventory, frozenResults } from '../tests/eval/history-scoring.ts';
import { inspectSource, verifyLock, rulesHash, liveHash, sources } from './history-source.mjs';

function run(args) {
  if(args.length!==2 || args[0]!=='--history') throw Error('Usage: node scripts/verify-regressions.mjs --history <local Git checkout>');
  const repo=realpathSync(args[1]);
  const probe=verifyLock();
  validateInventory();
  const rules=rulesHash();
  const live=new Map(moduleIDs.map(id=>[id,liveHash(id)]));
  let passed=0;
  for(const id of moduleIDs){
    try{
      const trials=['before','after','current'].map(phase=>inspectSource(repo,id,phase));
      const summary=scoreHistory(id,trials,live.get(id),rules);
      const {before,after}=sources[id];
      console.log(JSON.stringify({...summary,before,after,hashes:trials.map(x=>x.loaded)}));
      passed++;
    }catch(error){
      console.error(JSON.stringify({id,status:'unverified',error:String(error).slice(0,350)}));
    }
  }
  assert.equal(rulesHash(),rules,'rules changed during replay');
  for(const id of moduleIDs) assert.equal(liveHash(id),live.get(id),id+' changed during replay');
  const frozen=moduleIDs.map(frozenResults).filter(Boolean);
  const complete=passed===moduleIDs.length && passed>0;
  console.log(JSON.stringify({complete,passed,total:moduleIDs.length,rules,probe,node:process.version,
    firstPass:complete?{modules:frozen.length,detected:frozen.filter(x=>x.found.length>0).length,
      hypotheses:frozen.reduce((n,x)=>n+x.tested,0)}:null}));
  return complete?0:1;
}

if(import.meta.main) {
  try{process.exitCode=run(process.argv.slice(2));}
  catch(error){console.error(String(error).slice(0,350));process.exitCode=2;}
}
