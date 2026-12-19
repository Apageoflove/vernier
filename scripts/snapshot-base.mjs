// Derive a runtime-only input to the pinned local builder. Never change a sealed or selected generation.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {child,copyEntry,directory,makeDirectory,readBytes,sha,stat,scan} from './local-build-io.mjs';
import {inspect,prepare,resume} from './local-build-package.mjs';
import {withLock,status} from './local-build-selector.mjs';
import {checkBuildSpace,requireSpace} from './generation-space.mjs';
import {checkRecipe} from './desktop-entry.mjs';

const cache=path.resolve('E:/agent/codex/tmp/trutina-snapshot-base');
const source=path.resolve('F:/harness/continuation-worktree');
const store=path.resolve('F:/harness/trutina-launcher');
const node=path.resolve('E:/LLMLocal/mcp/runtime/node/node.exe');
const hex=s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);

/** Keep the runtime boundary of local-build-package, excluding only Pi's development declarations. */
export function runtimeMembers(files){
  assert.ok(Array.isArray(files)&&files.length);
  const leaves=new Set(),parents=new Set();
  return files.filter(({name,hash,size})=>{
    assert.ok(typeof name==='string'&&hex(hash)&&Number.isSafeInteger(size)&&size>=0);
    child(store,name);
    assert.ok(!/[\x00-\x1f<>"?*|]/.test(name));
    const key=name.toLowerCase();
    assert.ok(!leaves.has(key)&&!parents.has(key));
    leaves.add(key);
    for(let p=path.posix.dirname(key);p!=='.';p=path.posix.dirname(p)){
      assert.ok(!leaves.has(p));
      parents.add(p);
    }
    if(name==='resources/app.asar')return false;
    if(name.startsWith('resources/backend/harness/'))return name.startsWith('resources/backend/harness/knowledge-vector-runtime/');
    return !name.startsWith('resources/backend/pi-agent/')||!/\.d\.[mc]?ts$/.test(name);
  });
}

/** Only the digest approved by the caller may select a candidate base directory. */
export function compactBase(trust){
  assert.ok(hex(trust));
  return child(cache,trust);
}

/** Report real copy and verification progress even while fs work is synchronous. */
function progress(phase,bytes){
  const now=performance.now();
  if(!bytes||now-last>=4000){console.error(JSON.stringify({phase,bytes}));last=now;}
}
let last=-Infinity;

/** Check that the staged runtime contains precisely the pinned byte set, with no added imports. */
function checkBase(base,entries){
  const have=scan(base,undefined,n=>progress('check-base',total+=n));
  assert.equal(have.length,entries.length);
  const expected=new Map(entries.map(e=>[e.name,e]));
  for(const e of have){
    const ref=expected.get(e.name);
    assert.ok(ref&&ref.size===e.size&&ref.hash===e.hash,'unexpected runtime entry '+e.name);
  }
}
let total=0;

/** Read the operator's sealed baseline, never ambient node_modules or the current selector. */
function stage(id,seal){
  assert.ok(hex(id)&&hex(seal));
  const root=child(store,'generations/'+id);
  directory(root);
  directory(child(store,'manifests'));
  const raw=readBytes(child(store,'manifests/'+id+'.json'));
  assert.equal(sha(raw),seal);
  const manifest=JSON.parse(raw);
  assert.equal(manifest.buildId,id);
  const entries=runtimeMembers(manifest.files);
  requireSpace(path.parse(cache).root,entries);
  const base=makeDirectory(child(cache,'staging-'+seal));
  let bytes=0;
  for(const entry of entries){
    if(!stat(child(base,entry.name)))copyEntry(root,base,entry,n=>progress('stage',bytes+=n));
  }
  checkBase(base,entries);
  const candidate=inspect({source,store,node,base,progress});
  const dest=compactBase(candidate.trustId);
  // Both directories are siblings in a canonical cache. Never replace an existing base.
  directory(base);
  if(path.dirname(base)!==cache||path.dirname(dest)!==cache)throw Error('unsafe cache');
  if(stat(dest))checkBase(dest,entries);
  else fs.renameSync(base,dest);
  return {base:dest,trustId:candidate.trustId,files:entries.length,baseline:id,seal};
}

/** Create or resume an unselected release under the same lock and checks as the local builder. */
async function main([action,pin,extra,...rest]){
  assert.ok(!rest.length&&hex(pin)&&process.platform==='win32'&&process.execPath===node);
  assert.equal(import.meta.dirname,path.join(source,'scripts'));
  checkRecipe();
  directory(store);
  if(action==='stage')return stage(pin,extra);
  const layout={source,store,node,base:compactBase(pin),progress};
  directory(layout.base);
  if(action==='inspect'&&extra===undefined){
    const result=inspect(layout);
    assert.equal(result.trustId,pin);
    return result;
  }
  assert.ok((action==='prepare'&&extra===undefined)||(action==='resume'&&hex(extra)));
  return withLock(store,()=>{
    if(action==='prepare'){
      checkBuildSpace(layout);
      return prepare(layout,pin);
    }
    const s=status(store);
    if([s.current,s.previous,s.pending].some(slot=>slot?.buildId===extra))throw Error('selected build');
    checkBuildSpace(layout);
    return resume(layout,pin,extra);
  });
}
if(import.meta.main)console.log(JSON.stringify(await main(process.argv.slice(2))));
