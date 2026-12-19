import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpRoot } from '../helpers/platform.ts';
import { createPlugins } from '../../src/plugins/market.ts';
import { McpHost } from '../../src/chat/mcp-host.ts';
import { decide } from '../../src/chat/permissions.ts';
const scratch=()=>mkdtempSync(join(tmpRoot,'plugin-test-'));

test('offline lifecycle, withheld credentials, restart and adapter discovery',async()=>{
  const root=scratch(), p=createPlugins(root,root);
  assert.equal(p.list().length,16);
  assert.throws(()=>p.change('gmail','install',{}),/信任/);
  for (const [id,config] of [['gmail',{token:'fake-mail-token'}],['outlook',{token:'fake-mail-token'}],['qq-mail',{address:'unit@example.invalid',token:'fake-mail-token'}],['lark',{home:root}]] as const) {
    p.change(id,'install',{trust:true});
    assert.throws(()=>p.run(id),/尚未配置/);
    p.change(id,'configure',{config});
    assert.doesNotMatch(JSON.stringify(p.list()),/fake-mail-token/);
    const names=(await p.run(id)).tools!.map(t=>t.name);
    assert.equal(names.length,2);
    const revision=p.list().find(v=>v.id===id)!.revision!;
    p.change(id,'disable',{});assert.throws(()=>p.run(id),/停用/);
    p.change(id,'enable',{trust:true});assert.throws(()=>p.run(id,{name:'send_mail',args:{},revision}),/变更/);
    p.change(id,'uninstall',{});
  }
  p.change('unity','install',{trust:true});await p.close();
  const q=createPlugins(root,root);assert.equal(q.list().find(v=>v.id==='unity')!.enabled,true);await q.close();
});
test('local manifest preview hash and real stdio invocation',async()=>{
  const root=scratch(), pkg=join(root,'pkg'), runtime=join(root,'runtime');mkdirSync(join(pkg,'.codex-plugin'),{recursive:true});
  const argv = ['-y', '--', '带 空格的目录', '--label=A B'];
  const source=join(pkg,'fixture.mjs');writeFileSync(source,`import {createInterface} from 'node:readline';for await(const line of createInterface({input:process.stdin})){const m=JSON.parse(line); if(!m.id)continue; const result=m.method==='initialize'?{protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}:m.method==='tools/list'?{tools:[{name:'echo',inputSchema:{type:'object'}}]}:{content:[{type:'text',text:JSON.stringify({text:m.params.arguments.text,argv:process.argv.slice(2)})}]};console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));}`);
  writeFileSync(join(pkg,'.codex-plugin','plugin.json'),JSON.stringify({name:'unit-fixture',mcpServers:{demo:{command:process.execPath,args:[source,...argv]}}}));
  const p=createPlugins(runtime,root), preview=p.inspect(pkg);assert.throws(()=>p.import(pkg,'old',true),/审阅/);p.import(pkg,preview.hash,true);
  assert.equal((await p.run('unit-fixture')).tools![0]!.name,'echo');const revision=p.list().find(e=>e.id==='unit-fixture')!.revision!;
  try {
    const reply = await p.run('unit-fixture', {name:'echo', args:{text:'local'}, revision});
    const block = reply.content![0]!;
    assert.equal(block.type, 'text');
    assert.deepEqual(JSON.parse(String(block.text)), {text:'local', argv});
  } finally { await p.close(); }
});
test('deadline and shutdown reclaim the unresponsive stdio PID',async()=>{
  const root=scratch(), marker=join(root,'pid');const h=new McpHost();
  const endpoint={command:process.execPath,args:['-e',`require('node:fs').writeFileSync(${JSON.stringify(marker)},String(process.pid));setInterval(()=>{},10000)`]};
  await assert.rejects(h.run('hang',endpoint,root,undefined,undefined,400));assert.ok(existsSync(marker));
  assert.throws(()=>process.kill(Number(readFileSync(marker,'utf8')),0));await h.close();assert.throws(()=>h.run('hang',endpoint,root));
});
test('all permission modes require approval and reject nested protected paths',()=>{
  const project=scratch();for(const mode of ['ask','auto-edit','full'] as const){const base={project,mode,tool:'plugin_call'};
    assert.equal(decide({...base,args:{plugin:'gmail',tool:'send_mail',arguments:{to:'a@example.invalid'}}}).decision,'ask');
    assert.equal(decide({...base,access:'read',args:{}}).decision,'deny');
    assert.equal(decide({...base,runtime:project,args:{arguments:{files:[join(project,'secret')]}}}).decision,'deny');
  }
});
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';
import { discoverMediaTools } from '../../src/chat/media-tools.ts';

test('game and auxiliary registrations negotiate a local HTTP server and close each session',async()=>{
  const root=scratch(), p=createPlugins(root,root);
  let calls=0,closed=0;
  const server=createServer(async(req,res)=>{
    if(req.method==='DELETE'){closed++;res.writeHead(200).end();return;}
    const chunks=[];for await(const chunk of req) chunks.push(chunk);
    const m=JSON.parse(Buffer.concat(chunks).toString());
    if(m.id===undefined){res.writeHead(202).end();return;}
    const result=m.method==='initialize'?{protocolVersion:m.params.protocolVersion,serverInfo:{name:'fake-editor',version:'1'},capabilities:{tools:{}}}:m.method==='tools/list'?{tools:[{name:'scene',inputSchema:{type:'object'}}]}:{content:[{type:'text',text:'local-scene'}]};
    if(m.method==='tools/call') calls++;
    res.writeHead(200,{'Content-Type':'application/json','Mcp-Session-Id':'fake'}).end(JSON.stringify({id:m.id,jsonrpc:'2.0',result}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const url=`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  try {
    for(const id of ['godot','unity','blender','capcut','devtools','minimax','yuque','notion']){
      const installed=p.change(id,'install',{trust:true,config:{url}}).find(row=>row.id===id)!;
      assert.equal((await p.run(id)).tools![0]!.name,'scene');
      await p.run(id,{revision:installed.revision!,name:'scene',args:{}});
    }
    assert.equal(calls,8);assert.equal(closed,16);
  } finally {await p.close();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});
const media=discoverMediaTools();
test('actual FFmpeg clip and probe stay inside test scratch',{skip:!media.ffmpeg||!media.ffprobe?'缺少 FFmpeg':false},async()=>{
  const root=scratch(), p=createPlugins(root,root), file=join(root,'input.mp4'),output=join(root,'clip.mp4');
  execFileSync(media.ffmpeg!.path,['-nostdin','-loglevel','error','-f','lavfi','-i','color=c=blue:s=64x64:r=12','-t','1',file]);
  try {
    const revision=p.change('ffmpeg','install',{trust:true}).find(row=>row.id==='ffmpeg')!.revision!;
    await p.run('ffmpeg',{revision,name:'trim',args:{file,output,start:0.1,duration:0.5}});
    const probe=await p.run('ffmpeg',{revision,name:'probe',args:{file:output}});
    assert.match(JSON.stringify(probe.content),/video/);assert.ok(existsSync(output));
  } finally {await p.close();}
});

test('Gmail and Graph build mail requests against a fake fetch with no socket', async()=>{
  const root=scratch(), preload=join(root,'mock-fetch.mjs'), seen=join(root,'seen.json');
  writeFileSync(preload,`import {writeFileSync} from 'node:fs';globalThis.fetch=async(url,init)=>{writeFileSync(${JSON.stringify(seen)},JSON.stringify({url,method:init.method,body:init.body}));return new Response('{}',{status:200});};`);
  const adapter=new URL('../../src/plugins/adapter.mjs',import.meta.url);
  const host=new McpHost();
  try {
    for(const id of ['gmail','outlook']) {
      const endpoint={command:process.execPath,args:['--import',pathToFileURL(preload).href,fileURLToPath(adapter),id],env:{ACCOUNT_TOKEN:'fake'}};
      await host.run(id,endpoint,root,{name:'list_inbox',args:{}});
      assert.equal(JSON.parse(readFileSync(seen,'utf8')).method,'GET');
      await host.run(id,endpoint,root,{name:'send_mail',args:{to:'test@example.invalid',subject:'本地测试',body:'内容'}});
      const sent=JSON.parse(readFileSync(seen,'utf8'));assert.equal(sent.method,'POST');const body=JSON.parse(sent.body);
      if(id==='gmail') assert.match(Buffer.from(body.raw,'base64url').toString(),/To: test@example.invalid/);
      else assert.equal(body.message.toRecipients[0].emailAddress.address,'test@example.invalid');
    }
  } finally {await host.close();}
});
import { fileURLToPath, pathToFileURL } from 'node:url';

test('sample-8: plugin_call honors each approved call deadline', async () => {
  const root = scratch(), plugins = createPlugins(root, root);
  const server = createServer(async (request, response) => {
    if (request.method === 'DELETE') { response.writeHead(200).end(); return; }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const m = JSON.parse(Buffer.concat(chunks).toString());
    if (m.id === undefined) { response.writeHead(202).end(); return; }
    const result = m.method === 'initialize'
      ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'timer', version: '1' } }
      : { content: [{ type: 'text', text: 'local completion' }] };
    if (m.method === 'tools/call') await new Promise(resolve => setTimeout(resolve, 6000));
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    const { revision } = plugins.change('godot', 'install', { trust: true, config: { url } }).find(p => p.id === 'godot')!;
    const tools = await plugins.extension.tools!({ conversation: { id: 'test', origin: 'user' }, access: () => 'edit' } as any);
    const call = tools.find(tool => tool.name === 'plugin_call')!;
    const invoke = (timeoutMs: number) => call.execute('local', { plugin: 'godot', tool: 'delay', arguments: {}, revision, timeoutMs }, undefined, undefined, {} as any);
    const [long, short] = await Promise.allSettled([invoke(10000), invoke(4000)]);
    assert.equal(long.status, 'fulfilled');
    assert.equal(short.status, 'rejected');
    if (short.status === 'rejected') assert.match(String(short.reason), /超时/);
  } finally { await plugins.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('sample-8: virtual deadlines arrive independently at the MCP host', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const receipts: Array<[number, string, number]> = [];
  t.mock.method(McpHost.prototype, 'run', (...[, , , , , budget = 20000]: Parameters<McpHost['run']>) =>
    new Promise((resolve, reject) => {
      setTimeout(() => {
        if (budget < 6000) {
          receipts.push([budget, 'timeout', Date.now()]);
          reject(new Error('virtual deadline'));
        } else {
          receipts.push([budget, 'success', Date.now()]);
          resolve({ content: [{ type: 'text', text: 'completed' }] });
        }
      }, Math.min(budget, 6000));
    }));
  const root = scratch(), plugins = createPlugins(root, root);
  try {
    const { revision } = plugins.change('godot', 'install', { trust: true, config: { url: 'http://127.0.0.1' } }).find(p => p.id === 'godot')!;
    const tools = await plugins.extension.tools!({ conversation: { id: 'virtual', origin: 'user' }, access: () => 'edit' } as any);
    const call = tools.find(tool => tool.name === 'plugin_call')!;
    const outcomes = Promise.allSettled([10000, 4000].map(timeoutMs => call.execute('local', {
      plugin: 'godot', tool: 'delay', arguments: {}, revision, timeoutMs,
    }, undefined, undefined, {} as any)));
    t.mock.timers.tick(4000);
    assert.deepEqual(receipts, [[4000, 'timeout', 4000]]);
    t.mock.timers.tick(2000);
    assert.deepEqual(receipts, [[4000, 'timeout', 4000], [10000, 'success', 6000]]);
    assert.deepEqual((await outcomes).map(r => r.status), ['fulfilled', 'rejected']);
  } finally { await plugins.close(); }
});
