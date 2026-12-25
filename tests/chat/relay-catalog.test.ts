/** The live catalog can retract fallback eligibility without changing a cached display row. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync,mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpRoot } from '../helpers/platform.ts';
import { createModelCatalog } from '../../src/chat/models.ts';
import { relayDecision } from '../../src/chat/relay-policy.ts';

test('no implicit capability, cached permission, display-name identity, or duplicate winner', async () => {
  mkdirSync(tmpRoot, { recursive:true });
  const runtime = mkdtempSync(join(tmpRoot,'relay-'));
  const id = 'channel/backup';
  const row = { id, owned_by:'provider', display_name:'Label', context_window:9000, max_output_tokens:3000,
    tool_call:true, modalities:{ input:['text','image'] }, pricing:{ prompt:0,completion:0 } };
  let data: unknown[] = [row];
  const options = { runtime, bus:{ emit() {} } as any, fetcher:async () => Response.json({ data }),
    relayPolicy:JSON.stringify({ version:1,order:['channel/main',id] }) };
  const catalog = createModelCatalog(options);
  const task = { current:'channel/main', context:6000, output:3000, api:'openai-completions', tools:true, image:true, critical:true };
  const result = () => relayDecision(catalog.relayOrder!,task,catalog.relayTarget!);
  assert.equal(result().action,'hold');
  await catalog.refresh();
  const uncertain = result();
  assert.ok(uncertain.action === 'hold' && uncertain.reason.includes('服务身份'));
  data = [{ ...row, model:'provider/actual' }];
  await catalog.refresh();
  assert.deepEqual(result(), { action:'confirm',id });
  assert.equal(createModelCatalog(options).relayTarget!(id),undefined);
  for (const invalid of [{ ...row,model:'provider/actual',tool_call:undefined },{ ...row,model:'provider/actual',modalities:{} },
    { ...row,model:'provider/actual',context_window:undefined }]) {
    data = [invalid];
    await catalog.refresh();
    assert.equal(result().action,'hold');
  }
  data = [{ ...row,model:'provider/actual' },row];
  await catalog.refresh();
  assert.equal(result().action,'hold');
  data = [];
  await catalog.refresh();
  assert.equal(catalog.relayTarget!(id),undefined);
  await catalog.stop();
});

test('independent host attestation is fresh, tied to the exact gateway row and fails closed on conflict or revocation',async t=>{
  const id='channel/secondary';
  const row={id,owned_by:'provider',context_window:8000,max_output_tokens:1000,tool_call:true,
    modalities:{input:['text']},pricing:{prompt:0,completion:0}};
  let data:unknown[]=[row];
  const base={runtime:mkdtempSync(join(tmpRoot,'attestation-')),bus:{emit(){}} as any,
    magpieBaseUrl:'http://127.0.0.1:3425',relayPolicy:JSON.stringify({version:1,order:['channel/main',id]}),
    fetcher:async()=>Response.json({data})};
  let lookup:Record<string,string>={};
  let proof:any;
  const catalog=createModelCatalog({...base,attestation:(input)=>{lookup={...input};return proof;}});
  t.after(()=>catalog.stop());
  await catalog.refresh();
  const get=()=>catalog.relayTarget!(id);
  assert.equal(get()?.served,undefined);
  assert.match(lookup.digest!,/^[0-9a-f]{64}$/);
  const valid={...lookup,served:'wire/alias',revision:'r1',issued:Date.now()-1000,until:Date.now()+60000};
  proof=valid;
  assert.equal(get()?.served,valid.served);
  assert.equal(get()?.revision,'r1');
  for(const patch of [{issued:Date.now()+5000},{until:Date.now()-1},{until:Date.now()+120000},
    {revision:''},{id:'channel/nope'},{gateway:'http://elsewhere'},{served:id},{served:' '},{digest:'wrong'}]){
    proof={...valid,...patch};
    assert.equal(get()?.served,undefined,JSON.stringify(patch));
  }
  proof=valid;
  data=[{...row,max_output_tokens:2000}];await catalog.refresh();
  assert.equal(get()?.served,undefined);
  data=[{...row,model:'wire/other'}];await catalog.refresh();
  assert.equal(get()?.served,undefined);
  proof=undefined;
  assert.equal(get()?.served,undefined);
  data=[row,row];await catalog.refresh();assert.equal(get(),undefined);
});
