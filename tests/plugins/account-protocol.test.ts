import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpRoot } from '../helpers/platform.ts';
import { catalog } from '../../src/plugins/catalog.ts';
import { McpHost } from '../../src/chat/mcp-host.ts';

const local = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const scratch = () => mkdtempSync(join(tmpRoot, 'protocol-'));

test('QQ inspects the latest ten UIDs and submits a plain text message over synthetic TLS transports', async t => {
  const host = new McpHost(), root = scratch();
  t.after(() => host.close());
  const endpoint = catalog.find(e => e.id === 'qq-mail')!.endpoint({address:'sender@example.invalid',token:'fixture-only'});
  assert.ok('command' in endpoint);
  endpoint.args.splice(-1, 0, local('./qq-transport.py'));
  const list = {name:'list_inbox', args:{}};
  const send = {name:'send_mail', args:{to:'receiver@example.invalid',subject:'进度 42',body:'第一行\nsecond line'}};
  const read = await host.run('qq-mail', endpoint, root, list);
  assert.ok(read.content?.[0]?.type === 'text');
  assert.deepEqual(JSON.parse(String(read.content![0].text)), ['12','11','10','9','8','7','6','5','4','3']);
  const sent = await host.run('qq-mail', endpoint, root, send);
  assert.ok(sent.content?.[0]?.type === 'text');
  assert.equal(JSON.parse(String(sent.content![0].text)), 'SMTP 已接受邮件');
  endpoint.env!.FAIL = '1';
  for (const request of [list, send]) {
    await assert.rejects(host.run('qq-mail', endpoint, root, request));
    assert.match(host.failure('qq-mail'), /QQ 邮箱操作失败/);
    assert.doesNotMatch(host.failure('qq-mail'), /fixture-only/);
  }
});

test('Lark CLI receives literal message text and returns status and command errors', async t => {
  const host = new McpHost(), root = scratch();
  t.after(() => host.close());
  // Node runs the local auth/im fixture as its script, preserving the actual execFile argv boundary.
  const fixture = `if(process.env.FAIL) process.exit(2); console.log(JSON.stringify({args:process.argv.slice(2),home:process.env.LARKSUITE_CLI_CONFIG_DIR}));`;
  for (const verb of ['auth','im']) writeFileSync(join(root, verb), fixture);
  const endpoint = {command:process.execPath, args:[local('../../src/plugins/adapter.mjs'),'lark'], env:{LARK_BIN:process.execPath,LARKSUITE_CLI_CONFIG_DIR:root,FAIL:''}};
  const status = {name:'auth_status',args:{}};
  assert.deepEqual((await host.run('lark',endpoint,root)).tools!.map(t => t.name), ['auth_status','send_message']);
  const result = await host.run('lark',endpoint,root,status);
  assert.ok(result.content?.[0]?.type === 'text');
  assert.deepEqual(JSON.parse(String(result.content![0].text)), {args:['status'],home:root});
  const send = (body: string) => ({name:'send_message',args:{chat_id:'oc_demo',body}});
  for (const body of ['你好 "team"\n& --help','@notes.txt','-']) {
    const response = await host.run('lark',endpoint,root,send(body));
    assert.ok(response.content?.[0]?.type === 'text');
    const {args,home} = JSON.parse(String(response.content![0].text));
    assert.equal(home,root);
    assert.deepEqual(args.slice(0,3), ['+messages-send','--chat-id','oc_demo']);
    assert.deepEqual(args.slice(3), ['--msg-type','text','--content='+JSON.stringify({text:body})]);
  }
  endpoint.env.FAIL = '1';
  for (const request of [status, send('hello')]) {
    await assert.rejects(host.run('lark',endpoint,root,request));
    assert.match(host.failure('lark'), /工具执行失败/);
  }
});

test('GitHub sends read-only headers to the hosted MCP endpoint and redacts rejected credentials', async t => {
  const host = new McpHost(), root = scratch(), token = 'synthetic-access-value';
  t.after(() => host.close());
  const endpoint = catalog.find(e => e.id === 'github')!.endpoint({token});
  let failure = '';
  const methods: string[] = [];
  t.mock.method(globalThis,'fetch', async (url: URL, init: RequestInit) => {
    assert.equal(String(url),'https://api.githubcopilot.com/mcp/');
    const headers = new Headers(init.headers);
    assert.ok(headers.get('authorization') === `Bearer ${token}`);
    assert.equal(headers.get('x-mcp-readonly'),'true');
    assert.equal(init.redirect,'error');
    const msg = JSON.parse(String(init.body));
    methods.push(msg.method);
    if (failure === 'http') return new Response(`denied Bearer ${token}`, {status:401});
    if (failure === 'rpc') return Response.json({jsonrpc:'2.0',id:msg.id,error:{code:-32000,message:`invalid credential ${token}`}});
    if (msg.id === undefined) return new Response(null,{status:202});
    const result = msg.method === 'initialize' ? {protocolVersion:msg.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}} : {tools:[{name:'get_me',inputSchema:{type:'object'}}]};
    return Response.json({jsonrpc:'2.0',id:msg.id,result});
  });
  assert.deepEqual((await host.run('github',endpoint,root)).tools!.map(t=>t.name), ['get_me']);
  assert.deepEqual(methods,['initialize','notifications/initialized','tools/list']);
  failure = 'http';
  await assert.rejects(host.run('github',endpoint,root));
  assert.match(host.failure('github'), /authentication/i);
  assert.ok(!host.failure('github').includes(token));
  failure = 'rpc';
  await assert.rejects(host.run('github',endpoint,root));
  assert.match(host.failure('github'), /invalid credential/);
  assert.ok(!host.failure('github').includes(token));
});