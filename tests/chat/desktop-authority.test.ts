/** Host authorization is independent of chat content and cannot be expanded by a client. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {createHash} from 'node:crypto';
import {desktopGrant, endpointGate, relayEffort} from '../../src/chat/host-boundary.ts';
import {installFetchRouter} from '../../src/chat/proxy.ts';
import type {ModelInfo} from '../../src/chat/types.ts';

test('one desktop grant binds an exact project, owner, turn, task and validity interval',()=>{
  const model='magpie/local/check',scope='425f18bf-e49c-4d49-9603-8c2612a7fb90';
  const approval={grant:{scope,models:[model],id:'a',until:Date.now()+50000,requests:3,tokens:60,microUSD:60,
    main:{requests:1,tokens:10,microUSD:10},terms:[{provider:'magpie',id:'local/check',served:'local/check',nanoUSDPerToken:5}]},
    conversationId:'c',project:'sample',digest:createHash('sha256').update('check').digest('hex')};
  const compiled=desktopGrant(JSON.stringify(approval));
  assert.deepEqual(compiled.summary,{conversationId:'c',requestId:scope,digest:approval.digest,until:approval.grant.until,requests:3,microUSD:60});
  const args={id:'c',project:'sample',text:'check',requestId:scope};
  assert.doesNotThrow(()=>compiled.guard(args));
  for(const patch of [{id:'d'},{project:'another'},{requestId:'fake'},{text:'changed'},{attachment:true}])
    assert.throws(()=>compiled.guard({...args,...patch}));
  assert.throws(()=>desktopGrant(JSON.stringify({...approval,digest:'bad'})));
  assert.throws(()=>desktopGrant(JSON.stringify({...approval,grant:{...approval.grant,until:1}})));
});

test('an offline desktop refuses indirect SDK and plugin fetches before proxy or network',async t=>{
  let forwarded=0;
  t.mock.method(globalThis,'fetch',async()=>{forwarded++;return new Response();});
  const gate=endpointGate({HARNESS_TRUTINA_OFFLINE:'1'});
  const restore=installFetchRouter(()=>null,()=>gate('plugin'));
  try{
    await assert.rejects(fetch('https://fixture.invalid/'),/离线/);
    await assert.rejects(fetch('http://127.0.0.1:1/'),/离线/);
    assert.equal(forwarded,0);
  }finally{restore();}
});

test('relay requires the same dynamic effort capability, not a weaker catalog default',()=>{
  const limited:ModelInfo={id:'fixture/check',providerId:'fixture',label:'check',source:'magpie',vision:false,toolCall:true,
    reasoning:true,supportedReasoningLevels:['low','high'],api:'openai-completions',contextWindow:128000,maxOutputTokens:1000,pricing:null};
  assert.equal(relayEffort(limited,'max'),false);
  assert.equal(relayEffort(limited,'high'),true);
  assert.equal(relayEffort({...limited,supportedReasoningLevels:undefined},'high'),false);
});
