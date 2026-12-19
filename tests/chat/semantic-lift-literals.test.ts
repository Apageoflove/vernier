/** Literal lookups must preserve punctuation, surrounding boundaries and source text. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpRoot } from '../helpers/platform.ts';
import { openKnowledge } from '../../src/chat/knowledge.ts';

test('paths, symbols and error codes cannot match a prefix or an unrelated section', async t => {
  const runtime = mkdtempSync(join(tmpRoot,'literal-'));
  const context = {ownerId:'fixture', management:true, projectId:'fixture'};
  const store = openKnowledge(runtime,{embedder:null});
  t.after(async () => { await store.close(); rmSync(runtime,{recursive:true,force:true}); });
  const good = 'Failure in src/worker/run.ts at resolveTask() and Foo::bar with ERR_AUTH_410 / E0215. ENOENT 0x8010000A';
  store.importDocument(context,{filename:'good.md',markdown:good});
  store.importDocument(context,{filename:'bad.md',markdown:'src/worker/run.ts.bak resolveTaskExtra Foo::bar2 ERR_AUTH_4100 E02150'});
  store.importDocument(context,{filename:'other.md',markdown:'other/src/worker/run.ts is a different file. 请解释这个错误。'});
  for (const query of ['src\\worker\\run.ts','查找 resolveTask() 的实现位置','Foo::bar','ERR_AUTH_410','E0215']) {
    const {hits} = await store.search(context,query);
    assert.deepEqual(hits.map(hit=>hit.filename),['good.md'],query);
    assert.equal(store.read(context,hits[0]!)?.text,good);
  }
  for (const query of ['ERR_AUTH_411', 'E0216','resolveTaskOther()', 'src/worker/test.ts','Foo::baz','resolveTask() ERR_AUTH_402']) {
    assert.deepEqual((await store.search(context,query)).hits,[],query);
  }
  for (const query of ['请解释这个 ENOENT 错误','请解释这个 0x8010000A 错误']) {
    assert.deepEqual((await store.search(context,query)).hits.map(hit=>hit.filename),['good.md'],query);
  }
});
