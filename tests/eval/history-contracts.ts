// Each contract describes an observable boundary, independent of the implementation.
// The second outcome is the *specific* pre-fix failure. Crashes never count as detection.
import { strict as assert } from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import { classifyProbe } from './history-blind.ts';

type APIs = {
  'verify-gate': typeof import('../../src/chat/verify-gate.ts');
  'cache-usage': typeof import('../../src/chat/cache-usage.ts');
  usage: typeof import('../../src/chat/usage.ts');
  'independent-check': typeof import('../../src/chat/independent-check.ts');
  'request-ledger': typeof import('../../src/chat/request-ledger.ts');
  'checked-rows': typeof import('../../src/chat/checked-rows.ts');
  errors: typeof import('../../src/chat/errors.ts');
  'relay-policy': typeof import('../../src/chat/relay-policy.ts');
};
export type ModuleID = keyof APIs;
type Stage = 'development'|'known'|'holdout'|'promoted';
type Rule<M extends ModuleID> = {
  stage:Stage;
  expected:string;
  previous:string;
  observe:(api:APIs[M])=>string|Promise<string>;
};
const scope = {scope:'review',revision:1,snapshot:()=>'locked',runner:'native'};
export const contracts = {
  'verify-gate': {
    stage:'development', expected:'description', previous:'claim',
    observe({claimsCompletion}) {
      for(const status of ['done','completed']) {
        const text='合法状态：'+status;
        // A negative-only classifier would also make the incident disappear.
        assert.equal(claimsCompletion(text+'。本轮修复已完成。'),true);
        if(claimsCompletion(text))return 'claim';
      }
      return 'description';
    }
  },
  'cache-usage': {
    stage:'development', expected:'reconciled', previous:'missing',
    observe({providerCacheUsage}) {
      const api='openai-completions';
      assert.equal(providerCacheUsage(api,{usage:{prompt_cache_hit_tokens:5,prompt_cache_miss_tokens:-1}}),undefined);
      for(const [hit,miss] of [[5,8],[0,13],[13,0]] as const) {
        const result=providerCacheUsage(api,{usage:{prompt_cache_hit_tokens:hit,prompt_cache_miss_tokens:miss}});
        if(result===undefined)return 'missing';
        assert.deepEqual(result,{cacheRead:hit,billedInput:hit+miss});
      }
      return 'reconciled';
    }
  },
  usage: {
    stage:'development', expected:'measured-zero', previous:'missing',
    observe({providerReasoningTokens:tokens}) {
      assert.equal(tokens({usage:{}}),undefined);
      assert.equal(tokens({usage:{thinking_tokens:2.5}}),undefined);
      const zero=tokens({usage:{completion_tokens_details:{thinking_tokens:0}}});
      if(zero===undefined)return 'missing';
      assert.equal(zero,0);
      assert.equal(tokens({message:{usage:{thinking_tokens:19}}}),19);
      return 'measured-zero';
    }
  },
  'independent-check': {
    stage:'known', expected:'revoked', previous:'stale-pass',
    async observe({independentCheck}) {
      let ok=true;
      const gate=independentCheck({...scope,required:['artifact'],run:async()=>({
        exit:ok?0:1,skipped:0,checks:[{id:'artifact',ok}]
      })});
      const body='candidate';
      const first=await gate.evaluate(body);
      assert.ok(first.receipt && gate.accepts(body,first.receipt));
      ok=false;
      const second=await gate.evaluate(body);
      assert.ok(second.error && !second.receipt);
      return gate.accepts(body,first.receipt)?'stale-pass':'revoked';
    }
  },
  'request-ledger': {
    stage:'known',expected:'blocked',previous:'offered',
    observe({createRequestLedger}) {
      const db=new DatabaseSync(':memory:');
      try {
        const ledger=createRequestLedger(db,{
          id:'reserve',scope:scope.scope,until:100,requests:5,tokens:1000,microUSD:500,
          main:{requests:1,tokens:300,microUSD:100},models:['channel/model'],unknownCost:'ceiling'
        },()=>1);
        const req={stage:'main' as const,scope:scope.scope,model:'channel/model',tokens:100,microUSD:10};
        const relay={...req,relay:true};
        assert.equal(ledger.available(relay),true);
        const key=ledger.reserve(req);
        assert.equal(ledger.available(relay),false);
        assert.equal(ledger.settle(key,null),'ceiling');
        assert.equal(ledger.accounting().uncertain.requests,1);
        if(ledger.available(relay))return 'offered';
        assert.throws(()=>ledger.reserve(relay),/未核账/);
        assert.equal(ledger.accounting().debited.requests,1);
        return 'blocked';
      }finally{db.close();}
    }
  },
  'checked-rows': {
    stage:'known',expected:'one-check',previous:'repeated-check',
    async observe({checkedRows}) {
      let calls=0;
      const plan={...scope,size:1,verify:(_:number,value:unknown)=>{calls++;return value===7;}};
      const rows=checkedRows(plan);
      const body='[7]';
      const outcomes=await Promise.allSettled([rows.submit(body,0),rows.submit(body,0)]);
      const winners=outcomes.filter(r=>r.status==='fulfilled');
      assert.equal(winners.length,1);
      assert.ok(rows.accepts(body,winners[0]!.value.receipt));
      assert.equal(outcomes[0]!.status,'fulfilled');
      const concurrent=calls;
      calls=0;
      const control=checkedRows(plan);
      assert.ok((await control.submit(body,0)).receipt);
      assert.ok(calls>0 && concurrent>=calls);
      return concurrent===calls?'one-check':'repeated-check';
    }
  },
  errors: {
    stage:'holdout',expected:'quota/quota',previous:'unknown/rate_limit',
    observe({classifyModelError}) {
      const data=new Map(classifyProbe(classifyModelError).map(o=>[o.id,o]));
      for(const id of ['temporary','auth-before-generic','context','network','status-in-token-count']){
        const entry=data.get(id)!;
        assert.equal(entry.actual,entry.expected);
      }
      return ['payment-required','quota-empty'].map(id=>data.get(id)!.actual).join('/');
    }
  },
  'relay-policy': {
    // Added *after* opening the holdout. This guard cannot improve the original score.
    stage:'promoted',expected:'hold',previous:'offer',
    observe({relayDecision}) {
      const order=['channel/source','channel/other'];
      const task={current:order[0]!,context:128,output:32,tools:true,image:false,critical:false,api:'openai-completions'};
      const resolve=(served:unknown)=>relayDecision(order,task,id=>({id,served:served as string,
        trusted:true,api:task.api,tools:true,context:160,output:32,price:{prompt:0,completion:0}}));
      assert.equal(resolve(order[1]).action,'offer');
      // A JSON array must not be implicitly coerced into a trusted service ID.
      return resolve([order[1]]).action;
    }
  },
} satisfies { [M in ModuleID]:Rule<M> };

export const moduleIDs=Object.keys(contracts) as ModuleID[];
export async function checkModule<M extends ModuleID>(id:M, api:APIs[M]) {
  const rule:Rule<M>=(contracts as {[K in ModuleID]:Rule<K>})[id];
  assert.notEqual(rule.expected,rule.previous);
  const actual=await rule.observe(api);
  assert.equal(typeof actual,'string');
  return {stage:rule.stage,actual,expected:rule.expected,previous:rule.previous};
}
