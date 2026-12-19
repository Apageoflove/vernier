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
