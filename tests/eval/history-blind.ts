// Fixed before inspecting the two later changes. These hypotheses are scored only
// on an old-fails / corrected-passes / current-passes transition. Unmatched hypotheses
// are not production policy. Never shrink this list after looking at the outcomes.
import type {classifyModelError} from '../../src/chat/errors.ts';
import type {relayDecision, RelayTarget} from '../../src/chat/relay-policy.ts';

type Finding = {id:string; expected:string; actual:string};
export function classifyProbe(classify:typeof classifyModelError):Finding[] {
  const examples = [
    ['quota-code', '429 insufficient_quota', 'quota'],
    ['payment-required', '402 Payment Required', 'quota'],
    ['empty-balance', 'insufficient balance', 'quota'],
    ['quota-empty', '429 quota exhausted', 'quota'],
    ['quota-depleted', 'quota depleted', 'quota'],
    ['no-credits', 'out of credits', 'quota'],
    ['low-balance', 'credit balance is too low', 'quota'],
    ['account-limits', '账户余额不足', 'quota'],
    ['auth-before-generic', '401 invalid API key', 'auth'],
    ['temporary', '429 too many requests, retry-after: 15', 'rate_limit'],
    ['capacity', '503 service unavailable', 'overloaded'],
    ['context', '400 maximum context length exceeded', 'context_length'],
    ['network', 'ECONNRESET', 'network'],
    ['status-in-token-count', 'usage=42900', 'unknown'],
  ] as const;
  return examples.map(([id,message,expected])=>({id,expected,actual:classify(message)}));
}

export function relayProbe(decide:typeof relayDecision):Finding[] {
  const order=['channel/source','channel/other'];
  const task={current:order[0],context:128,output:32,tools:true,image:false,critical:false,api:'openai-completions'};
  const base:RelayTarget={id:order[1],served:order[1],api:task.api,trusted:true,context:160,output:32,
    tools:true,image:true,price:{prompt:0,completion:0}};
  const examples:[string,Partial<RelayTarget>,string][]=[
    ['exact-fit',{},'offer'], ['untrusted',{trusted:false},'hold'],
    ['not-a-model',{served:'not a model'},'hold'],['missing-identity',{served:undefined},'hold'],
    ['different-id',{id:order[0]},'hold'],['same-served',{served:order[0]},'hold'],
    ['unpriced',{price:null},'hold'],['no-output-room',{context:159},'hold'],
    ['short-output',{output:31},'hold'],['missing-tools',{tools:undefined},'hold'],
    ['wrong-protocol',{api:'other'},'hold'],
  ];
  return examples.map(([id,change,expected])=>({id,expected,actual:decide(order,task,()=>({...base,...change})).action}));
}
