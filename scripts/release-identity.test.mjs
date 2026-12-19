import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import { describeRelease } from './release-identity.mjs';
import { packAsar, sha } from './local-build-io.mjs';

test('metadata is bound to both sealed packages and rejects a mismatched recipe',()=>{
  const bytes=(name)=>readFileSync(new URL('../'+name,import.meta.url));
  const root=bytes('package.json'),desktop=bytes('desktop/package.json'),lock=bytes('desktop/package-lock.json');
  const asar=packAsar([['package.json',desktop]]);
  const buildId='b'.repeat(64);
  const member=(name,data)=>({name,size:data.length,hash:sha(data)});
  const manifest=Buffer.from(JSON.stringify({buildId,trustId:'1'.repeat(64),files:[
    member('resources/app.asar',asar),member('resources/backend/harness/package.json',root)]}));
  const describe=(shell,recipe,seal=sha(manifest))=>describeRelease(buildId,seal,manifest,shell,root,recipe);
  const actual=describe(asar,lock);
  assert.equal(actual.displayVersion,JSON.parse(root.toString()).version+'+'+buildId.slice(0,12));
  assert.equal(actual.desktopHash,sha(desktop));
  assert.throws(()=>describe(asar,lock,'0'.repeat(64)),/manifest changed/);
  assert.throws(()=>describe(asar.subarray(1),lock),/app.asar/);
  const other=JSON.parse(lock.toString());
  other.version='99.0.0';
  assert.throws(()=>describe(asar,Buffer.from(JSON.stringify(other))),/recipe version mismatch/);
});
