import test from 'node:test';
import assert from 'node:assert/strict';
import { remoteDevices } from '../../src/chat/remote-devices.ts';
import { startWorkbench, type WorkbenchController } from '../../src/workbench/server.ts';
import type { ChatHttpContext } from '../../src/chat/http.ts';
import type { ChatEngine } from '../../src/chat/types.ts';

const engine = { listConversations: () => [{id:'c', title:'项目'}], getConversation: () => ({turns:[]}), send: async () => ({turnId:'t'}) } as unknown as ChatEngine;
test('single-use pairing, lockout, expiry and revocation', async () => {
  let time = 0; const remote = remoteDevices(engine, () => time);
  const expired = remote.start(); time += 300001;
  assert.throws(() => remote.claim(expired.id, expired.code, 'device'));
  const bad = remote.start(); for (let i=0; i<5; i++) assert.throws(() => remote.claim(bad.id, '', 'device'));
  assert.throws(() => remote.start()); time += 900001;
  const pair = remote.start(); const {token} = remote.claim(pair.id, pair.code, 'phone');
  assert.throws(() => remote.claim(pair.id, pair.code, 'phone'));
  const auth = 'Device ' + token; await remote.access(auth, 'list', {});
  assert.ok(!JSON.stringify(remote.status()).includes(token));
  await assert.rejects(remote.access(auth, 'send', {id:'c',text:'hello'}));
  remote.change(remote.status().devices[0]!.id, 'operator');
  assert.deepEqual(await remote.access(auth, 'send', {id:'c', text:'hello'}), {turnId:'t'});
  await assert.rejects(remote.access(auth, 'worktrees/finish', {}));
  time += 8*3600000; await assert.rejects(remote.access(auth, 'list', {}));
  const next = remote.start(); const second = remote.claim(next.id,next.code,'phone'); remote.change('*','revoke');
  await assert.rejects(remote.access('Device '+second.token,'list',{}));
});

test('normal HTTP entry checks Origin, device role and desktop capability independently', async t => {
  const remote = remoteDevices(engine);
  const ctx = { engine, remote, bus: { since: () => [] } } as unknown as ChatHttpContext;
  const server = await startWorkbench({} as WorkbenchController, {chat:ctx, port:0}); t.after(server.close);
  const url = new URL(server.url), key = url.hash.slice(5);
  function post(path: string, body: unknown, auth = '', origin = url.origin) {
    return fetch(url.origin + '/api/chat/' + path, { method:'POST', headers: {origin, authorization:auth, 'content-type':'application/json'}, body:JSON.stringify(body) });
  }
  const pair = await (await post('remote/start',{},'Bearer '+key)).json();
  assert.equal((await post('remote/claim',pair,'','https://invalid.example')).status,403);
  const claimed = await post('remote/claim',pair); assert.equal(claimed.status,200);
  const auth = 'Device ' + (await claimed.json()).token;
  assert.equal((await post('remote/device/list',{},auth)).status,200);
  assert.equal((await post('remote/device/send',{id:'c',text:'x'},auth)).status,403);
  for (const path of ['remote/start','remote/change','providers','worktrees/create','worktrees/123/finish']) assert.equal((await post(path,{},auth)).status,401,path);
  assert.equal((await fetch(url.origin+'/m/')).status,200);
  assert.match(await (await fetch(url.origin+'/')).text(), /btn-workspaces/);
});
