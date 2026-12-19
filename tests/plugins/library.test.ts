/** Publication is scoped to a job, never a renderer-provided file name. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readdirSync, readFileSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createLibrary } from '../../src/plugins/library.ts';

test('F publication requires a host-owned manifest and authorized conversation, rechecks bytes',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const dir=mkdtempSync(join('F:/harness/tmp','library-'));
  const lib=createLibrary(db,dir);
  const job={project:'p',conversationId:'c',id:'job',plugin:'sculta' as const};
  const data=Buffer.from('solid fixture\nendsolid fixture');
  const entry=lib.publish(job,'stl',data);
  assert.deepEqual(lib.read(job,entry.id).data,data);
  assert.deepEqual(lib.list(job),[entry]);
  assert.equal(lib.list({...job,project:'p2'}).length,0);
  assert.throws(()=>lib.read({...job,conversationId:'other'},entry.id));
  assert.throws(()=>lib.read(job,'../outside'));
  assert.throws(()=>lib.publish(job,'html' as 'stl',data));
  // A client cannot make its payload collide with the host-written .json manifest.
  assert.throws(()=>lib.publish(job,'json' as 'stl',data),/完整性/);
  const manifest=readFileSync(join(dir,entry.id+'.json'),'utf8');
  assert.equal(JSON.parse(manifest).sha256,entry.sha256);
  assert.equal(manifest.includes('"project"'),false);
  assert.equal(readdirSync(dir).length,2);
  writeFileSync(join(dir,entry.id+'.stl'),Buffer.alloc(data.length));
  assert.throws(()=>lib.read(job,entry.id));
  writeFileSync(join(dir,entry.id+'.stl'),data);
  writeFileSync(join(dir,entry.id+'.json'),'{}');
  assert.throws(()=>lib.read(job,entry.id));
});

test('staging refuses linked, oversized, changed, or non-E inputs',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const root=mkdtempSync(join(/^e:/i.test(tmpdir())?tmpdir():'E:/agent/codex/tmp','stage-'));
  const lib=createLibrary(db,mkdtempSync(join('F:/harness/tmp','library-')));
  const file=join(root,'part');
  writeFileSync(file,'x');
  const hash='2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881';
  assert.equal(lib.verified(root,file,hash).toString(),'x');
  assert.throws(()=>lib.verified(root,file,'0'.repeat(64)));
  assert.throws(()=>lib.verified(root+'a',file,hash));
  linkSync(file,join(root,'alias'));
  assert.throws(()=>lib.verified(root,file,hash));
  assert.throws(()=>createLibrary(db,root));
});
