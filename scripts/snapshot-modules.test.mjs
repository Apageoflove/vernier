// Reject corrupt maps, programmatic redirects and stale module bytes before any accelerated execution.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import { validateArchive, scoped } from '../src/snapshot-modules.mjs';
test('accelerator accepts only exact module graph keys within the verified roots',()=>{
 assert.ok(scoped('harness/src/cli.ts'));assert.ok(scoped('pi-agent/npm-global/node_modules/a/index.js'));
 for(const path of ['../secret','harness/src/../f.ts','pi-agent/./x.js','harness/src/file.ts?x','harness/src/E:/x.ts','harness/src/x%2fy.js','harness/src/bad\\x.js','harness/workbench/index.html'])assert.ok(!scoped(path));
 const good={format:1,node:process.versions.node,files:[['harness/src/a.ts','export const a=1;']],routes:[]};
 assert.doesNotThrow(()=>validateArchive(good));
 for(const x of [{format:2},{node:'0'},{files:[...good.files,...good.files]},{files:[['../x.js','']]},{routes:[['harness/src/a.ts','node:fs','harness/src/a.ts']]}])assert.throws(()=>validateArchive({...good,...x}));
});
