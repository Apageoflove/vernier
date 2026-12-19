/** Exercise project-scoped route selection, file actions and remote-only job identity. */
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {test} from 'node:test';
import {sshProjectBinding} from '../../src/execution/ssh-project.ts';

test('a host mapping selects only its project and no unsupported action runs locally',async()=>{
  const root=process.cwd();
  const env={HARNESS_SSH_PROJECT:root,HARNESS_SSH_ALIAS:'trutina-loop',HARNESS_SSH_WORKDIR:'/srv/test',
    HARNESS_SSH_KNOWN_HOSTS:resolve('known_hosts'), HARNESS_SSH_CONFIG:resolve('config')};
  assert.equal(sshProjectBinding({})(root),undefined);
  assert.throws(()=>sshProjectBinding({...env,HARNESS_SSH_KNOWN_HOSTS:''}));
  const events:string[]=[], files=new Map<string,Buffer>();
  const select=sshProjectBinding(env,()=>({
    id:'ssh:trutina-loop',nativeCwd:true,
    async readFile(p){return files.get(p)!;}, async writeFile(p,data){files.set(p,Buffer.from(data));},
    async exec(command,cwd,options){events.push(cwd,command);options.onJobStart?.('job-id');return {exitCode:0,jobId:'job-id'};},
    async kill(){},async attachJob(jobId){return {alive:true,jobId};}
  }));
  assert.equal(select(resolve('other')),undefined);
  const backend=select(root)!;
  await backend.files!.writeFile('file.txt','same root');
  assert.equal((await backend.files!.readFile(resolve('file.txt'))).toString(),'same root');
  assert.deepEqual([...files.keys()],['/srv/test/file.txt']);
  for(const file of ['../escape','.git/config','.env','/etc/passwd','C:/outside']) {
    await assert.rejects(async()=>backend.files!.readFile(file));
  }
  await backend.exec('pwd',resolve('sub'),{onData(){},shell:'bash',onJobStart:id=>events.push(id)});
  assert.deepEqual(events,['/srv/test/sub','pwd','job-id']);
  await assert.rejects(async()=>backend.exec('pwd',root,{onData(){},shell:'powershell'}));
  assert.equal((await backend.attachJob!('job-id')).alive,true);
});
