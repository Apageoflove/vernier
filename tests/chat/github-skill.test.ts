import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {skillAddress,githubSkill} from '../../src/chat/github-skill.ts';
const folder='https://github.com/example/recipes/tree/main/tools/writer';
test('one bundle from tree, blob, repo and raw URLs',()=>{
  for(const url of [folder,folder.replace('/tree/','/blob/')+'/SKILL.md','https://raw.githubusercontent.com/example/recipes/main/tools/writer/SKILL.md'])
    assert.deepEqual(skillAddress(url),{owner:'example',repo:'recipes',ref:'main',path:'tools/writer'});
  assert.equal(skillAddress('https://github.com/example/recipes').ref,'HEAD');
  for(const url of ['file:///anything',folder.replace('.com','.com.evil'),folder+'/../private',folder+'/%2e%2e',folder.replace('/tree/','/blob/')])
    assert.throws(()=>skillAddress(url));
});
test('only matched files, with pinned integrity and no redirect or link following',async()=>{
  const data=Buffer.from('hello');
  const sha=createHash('sha1').update('blob 5\0hello').digest('hex');
  let mode='100644',bad=false,truncated=false;
  const stub=async (url:unknown,init?:RequestInit)=>{
    assert.equal(init?.redirect,'error');
    const u=String(url);
    assert.ok(u.startsWith('https://api.github.com/repos/example/recipes/'));
    return Response.json(u.includes('/commits/')?{commit:{tree:{sha}}}:u.includes('/trees/')?{truncated,tree:[
      {type:'blob',mode,size:5,sha,path:'tools/writer/SKILL.md'},
      {type:'blob',mode,size:5,sha,path:'tools/writer/assets/note.txt'},
      {type:'blob',mode,size:5,sha,path:'other/SKILL.md'}]}:{content:(bad?Buffer.from('xxxxx'):data).toString('base64'),encoding:'base64'});
  };
  assert.deepEqual((await githubSkill(folder,stub)).map(x=>x[0]),['SKILL.md','assets/note.txt']);
  mode='120000';await assert.rejects(githubSkill(folder,stub),/链接/);
  mode='100644';bad=true;await assert.rejects(githubSkill(folder,stub),/校验/);
  truncated=true;await assert.rejects(githubSkill(folder,stub),/不完整/);
});
