/** Exercise the actual retry loop with in-process fake sessions. No network or inference. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRetry } from '../../src/chat/engine-retry.ts';
import type { Live, Run } from '../../src/chat/engine.ts';
import type { ModelCatalog, ChatSettings } from '../../src/chat/types.ts';

/** A quota error on every request catches accidental cycles and provider-error forwarding. */
async function scenario(access: 'edit'|'read', permit = false, images = false, failure = 'quota exceeded', identity = true, health?:Parameters<typeof createRetry>[0]['health']) {
  const order = ['route/a','route/b','route/c'];
  const log: string[] = [], notices: string[] = [], reserved: string[] = [];
  const run = { access, manualProject:true, controller:new AbortController(), usage:{ contextTokens:250 },
    turn:{ id:'turn',attachments:images ? [{kind:'image'}] : [],blocks:[] },
    sink:{ upsert(block: { text:string }) { notices.push(block.text); } } } as unknown as Run;
  const live = { model:{id:order[0], api:'test-api',maxOutputTokens:200},session:{
    async prompt(text:string) {
      assert.doesNotMatch(text,/PRIVATE/);
      assert.ok(log.length < 3);
      log.push(live.model.id);
      run.lastStopReason = 'error';
      run.errorMessage = failure + ' PRIVATE';
    },
  } } as unknown as Live;
  // The retry path may consult the relay policy, never discovery or provider registration.
  const unexpected = (): never => assert.fail('Unexpected model catalog call during relay');
  const catalog: ModelCatalog = {
    relayOrder: order,
    relayTarget(id) {
      return { id, served:identity ? 'host/actual' : undefined, trusted:true, api:'test-api',
        context:500,output:250,tools:true,image:true,price:{prompt:0,completion:0} };
    },
    list: unexpected, get: unexpected, refresh: unexpected, pick: unexpected, register: unexpected,
    listProviders: unexpected, saveProvider: unexpected, deleteProvider: unexpected, testProvider: unexpected,
    start: unexpected, stop: unexpected,
  };
  const retry = createRetry({ catalog, health, settings:()=>({engine:{fallbackAfter:1,fallbackModelId:'other/unsafe'}} as ChatSettings),
    retryBaseMs:1, retryMaxWaitMs:0, reserveRelay:(_run,id) => { reserved.push(id); return permit; },
    switchToFallback:async (_run,active,id) => { active.model = { ...active.model,id }; return true; } });
  await retry(run,live,'work');
  return { log, notices, reserved };
}

test('each forward hop requires its own reservation and no provider error crosses the boundary',async () => {
  const outcome = await scenario('read',true);
  assert.deepEqual(outcome.log,['route/a','route/b','route/c']);
  assert.deepEqual(outcome.reserved,['route/b','route/c']);
  assert.match(outcome.notices.join(''),/挂起/);
});
test('critical and image tasks need explicit approval even when money is available',async () => {
  for (const result of [await scenario('edit',true),await scenario('read',true,true)]) {
    assert.deepEqual(result.log,['route/a']);
    assert.deepEqual(result.reserved,[]);
    assert.match(result.notices.join(''),/确认/);
  }
});
test('no budget, service ambiguity or authentication failure cannot trigger an unrelated legacy backup',async () => {
  const denied = await scenario('read');
  assert.deepEqual(denied.log,['route/a']);
  assert.match(denied.notices.join(''),/预算/);
  const unknown = await scenario('read',true,false,'429',false);
  assert.deepEqual(unknown.log,['route/a']);
  assert.match(unknown.notices.join(''),/服务身份/);
  assert.deepEqual((await scenario('read',true,false,'401')).log,['route/a']);
});

test('quota relay skips only known unavailable successors and pauses when billing or credentials are unresolved',async()=>{
  const inspect=(_run:Run,id:string)=>({confirmed:true,state:id==='route/b'?'held' as const:'ready' as const,waitMs:0});
  const recovered=await scenario('read',true,false,'HTTP 402',true,inspect);
  assert.deepEqual(recovered.log,['route/a','route/c']);
  assert.deepEqual(recovered.reserved,['route/c']);
  for(const state of [{confirmed:false},{state:'unbound' as const},{cause:'auth'},{locked:true}]){
    const r=await scenario('read',true,false,'429 insufficient_quota',true,(run,id)=>({...inspect(run,id),...state}));
    assert.deepEqual(r.log,['route/a']);
    assert.deepEqual(r.reserved,[]);
  }
  const unsafe=await scenario('edit',true,false,'HTTP 402',true,inspect);
  assert.deepEqual(unsafe.log,['route/a']);
  assert.deepEqual(unsafe.reserved,[]);
});
