/** Exercise the phase-two operator commands over the real terminal entry point. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { tmpRoot } from '../helpers/platform.ts';

const exec = promisify(execFile);

/** Start a new CLI process with an isolated E: runtime. */
async function invoke(runtime: string, action: string, args: object = {}) {
  const result = await exec(process.execPath, [
    '--disable-warning=ExperimentalWarning', 'src/cli.ts', '--runtime', runtime, action, JSON.stringify(args),
  ], { timeout: 20_000, encoding: 'utf8' });
  return JSON.parse(result.stdout);
}

test('compaction through CLI keeps the original request and important errors', async () => {
  const runtime = mkdtempSync(`${tmpRoot}/harness-cli-context-`);
  const prompt = '不改其他模块，保留这个请求原文。';
  await invoke(runtime, 'new', { id: 'example', kind: 'read', project: process.cwd(), prompt });
  const result = await invoke(runtime, 'context', { id: 'example', budget: 10, errors: ['ERR_SAMPLE'], pending: ['复跑测试'] });
  assert.equal(result.overBudget, true);
  assert.equal(result.originalUserTextPreserved, true);
  assert.ok(result.text.includes(prompt));
  assert.ok(result.text.includes('ERR_SAMPLE'));
  assert.ok(result.text.includes('复跑测试'));
  const core = await invoke(runtime, 'core');
  assert.ok(core.bytes > 0 && core.bytes <= 3072);
});

test('normal CLI completes a stateless, real loopback MCP handshake and a read-only call', async () => {
  const runtime = mkdtempSync(`${tmpRoot}/harness-cli-mcp-`);
  const methods: string[] = [];
  const server = createServer(async (req, res) => {
    try {
      const message = JSON.parse((await Array.fromAsync(req)).join(''));
      methods.push(message.method);
      if (message.method === 'notifications/initialized') { res.writeHead(202).end(); return; }
      const values: Record<string, object> = {
        initialize: { protocolVersion: '2025-11-25', serverInfo: { name: 'test-loopback', version: '1' }, capabilities: { tools: {} } },
        'tools/list': { tools: [{ name: 'inspect', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] },
        'tools/call': { content: [{ type: 'text', text: 'done token=synthetic-value' }] },
      };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: values[message.method] }));
    } catch { res.writeHead(400).end(); }
  });
  // Windows may assign a port such as 5060 which Fetch rejects before connecting.
  for (let attempt = 1; ; attempt++) {
    try {
      await once(server.listen(randomInt(49152, 65536), '127.0.0.1'), 'listening');
      break;
    } catch (error) {
      if (attempt === 16) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EADDRINUSE' && code !== 'EACCES') throw error;
    }
  }
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const endpoint = `http://127.0.0.1:${address.port}/mcp`;
    const available = await invoke(runtime, 'mcp-list', { endpoint });
    assert.deepEqual(available.tools.map((tool: { name: string }) => tool.name), ['inspect']);
    const result = await invoke(runtime, 'mcp-call', { endpoint, tool: 'inspect', allowedTools: ['inspect'], arguments: {} });
    assert.match(result.content[0].text, /REDACTED/i);
    assert.ok(!result.content[0].text.includes('synthetic-value'));
    assert.ok(methods.includes('tools/call'));
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});
