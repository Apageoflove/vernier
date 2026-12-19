/** Test the constrained single-request Streamable HTTP MCP client. */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { callMcpTool, listMcpTools } from '../../src/phase2/mcp.ts';

type FetchCall = { input: Parameters<typeof fetch>[0]; init?: Parameters<typeof fetch>[1] };

interface JsonRpcRequest {
  jsonrpc: string;
  id: number | string;
  method: string;
  params?: unknown;
}

function calls(input: FetchCall[]): JsonRpcRequest[] {
  return input.map((call) => JSON.parse(String(call.init?.body ?? '{}')) as JsonRpcRequest);
}

function response(body: unknown, options: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      'content-type': 'application/json',
      'mcp-session-id': 'session-1',
      ...((options.headers ?? {}) as Record<string, string>),
    },
    statusText: options.statusText,
  });
}

function initializeResult() {
  return {
    protocolVersion: '2025-11-25',
    serverInfo: { name: 'fixture', version: '1.0.0' },
    capabilities: { tools: {} },
  };
}

function responseWithoutSession(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

test('listMcpTools performs initialize, initialized notification, and tools/list', async () => {
  const requests: FetchCall[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    requests.push({ input, init });
    const message = JSON.parse(String(init?.body)) as JsonRpcRequest;
    if (message.method === 'initialize') return response({ jsonrpc: '2.0', id: 1, result: initializeResult() });
    if (message.method === 'tools/list') {
      return response({
        jsonrpc: '2.0',
        id: 3,
        result: {
          tools: [{
            name: 'read_config',
            description: 'Read config',
            inputSchema: { type: 'object' },
            annotations: { readOnlyHint: true },
          }],
        },
      });
    }
    return new Response(null, { status: 202 });
  };

  const tools = await listMcpTools({ endpoint: 'http://127.0.0.1:8787/mcp', fetcher });
  assert.deepEqual(tools.tools, [{ name: 'read_config', description: 'Read config', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }]);
  assert.equal(tools.sessionId, 'session-1');
  assert.deepEqual(calls(requests).map((message) => message.method), ['initialize', 'notifications/initialized', 'tools/list']);
  assert.equal(String(requests[0].input), 'http://127.0.0.1:8787/mcp');
  assert.equal((requests[0].init?.headers as Record<string, string>)['mcp-session-id'], undefined);
  assert.equal((requests[2].init?.headers as Record<string, string>)['mcp-session-id'], 'session-1');
});

test('listMcpTools supports stateless servers without a session header', async () => {
  const requests: FetchCall[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    requests.push({ input, init });
    const message = JSON.parse(String(init?.body)) as JsonRpcRequest;
    if (message.method === 'initialize') return responseWithoutSession({ jsonrpc: '2.0', id: 1, result: initializeResult() });
    if (message.method === 'tools/list') {
      return responseWithoutSession({ jsonrpc: '2.0', id: 3, result: { tools: [] } });
    }
    return new Response(null, { status: 202 });
  };

  const tools = await listMcpTools({ endpoint: 'http://127.0.0.1:8787/mcp', fetcher });
  assert.deepEqual(tools, {
    tools: [],
    sessionId: null,
    protocolVersion: '2025-11-25',
    serverInfo: { name: 'fixture', version: '1.0.0' },
  });
  assert.deepEqual(calls(requests).map((message) => message.method), ['initialize', 'notifications/initialized', 'tools/list']);
  assert.ok(calls(requests).every((message) => message.id !== undefined || message.method === 'notifications/initialized'));
  assert.ok(requests.slice(1).every((request) => (request.init?.headers as Record<string, string>)['mcp-session-id'] === undefined));
});

test('callMcpTool allows only a host-supplied read-only tool allowlist and redacts output', async () => {
  const requests: FetchCall[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    requests.push({ input, init });
    const message = JSON.parse(String(init?.body)) as JsonRpcRequest;
    if (message.method === 'initialize') return response({ jsonrpc: '2.0', id: 1, result: initializeResult() });
    if (message.method === 'tools/call') {
      return response({
        jsonrpc: '2.0',
        id: 4,
        result: { content: [{ type: 'text', text: 'token: sk-live-abc123' }] },
      });
    }
    return new Response(null, { status: 202 });
  };

  const result = await callMcpTool({
    endpoint: 'http://127.0.0.1:8787/mcp',
    tool: 'read_config',
    arguments: { key: 'value' },
    allowedTools: ['read_config'],
    fetcher,
  });
  assert.equal(result.isError, false);
  assert.deepEqual(result.content, [{ type: 'text', text: 'token: [REDACTED]' }]);
  const messages = calls(requests);
  assert.equal(messages.at(-1)?.method, 'tools/call');
  assert.deepEqual(messages.at(-1)?.params, { name: 'read_config', arguments: { key: 'value' } });
});

test('callMcpTool keeps only text content and recursively redacts strings', async () => {
  const fetcher: typeof fetch = async (input, init) => {
    const message = JSON.parse(String(init?.body)) as JsonRpcRequest;
    if (message.method === 'initialize') return response({ jsonrpc: '2.0', id: 1, result: initializeResult() });
    return response({
      jsonrpc: '2.0',
      id: 4,
      result: {
        content: [{
          type: 'text',
          text: 'token: sk-live-abc123',
          unexpectedNested: { password: 'hunter2' },
          unexpectedArray: [{ api_key: 'abc123' }],
        }, { type: 'image', data: 'binary-or-secret' }],
      },
    });
  };
  const result = await callMcpTool({
    endpoint: 'http://127.0.0.1:8787/mcp',
    tool: 'read_config',
    arguments: {},
    allowedTools: ['read_config'],
    fetcher,
  });
  assert.deepEqual(result.content, [{ type: 'text', text: 'token: [REDACTED]' }, { type: 'text', text: '' }]);
});

test('MCP client accepts only literal loopback hosts and refuses redirects before follow', async () => {
  let connected = 0;
  const refuse: typeof fetch = async () => { connected += 1; throw new Error('fixture must not be reached'); };
  for (const endpoint of [
    'http://localhost/mcp',
    'http://example.com/mcp',
    'https://127.0.0.1/mcp',
    'http://127.0.0.1:8787/../mcp',
    'http://127.1:8787/mcp',
    'file://E:/agent/harness',
    'http://127.0.0.1:8787/./mcp',
    'http://127.0.0.1:8787/%2e%2e/mcp',
  ]) {
    await assert.rejects(() => listMcpTools({ endpoint, fetcher: refuse }), /loopback|redirect|http|dot segments|literal/i, endpoint);
  }
  assert.equal(connected, 0);

  let seen = 0;
  const fetcher: typeof fetch = async () => {
    seen += 1;
    return new Response('', { status: 302, headers: { location: 'http://127.0.0.1:9999/mcp' } });
  };
  await assert.rejects(
    () => callMcpTool({ endpoint: 'http://[::1]:8787/mcp', tool: 'read', arguments: {}, allowedTools: ['read'], fetcher }),
    /redirect/i,
  );
  assert.equal(seen, 1);
});

test('MCP client validates JSON-RPC id, version, session header, and HTTP status', async () => {
  const invalidBodies: readonly [Record<string, unknown>, RegExp][] = [
    [{ jsonrpc: '1.0', id: 1, result: initializeResult() }, /jsonrpc/i],
    [{ jsonrpc: '2.0', id: 999, result: initializeResult() }, /id/i],
    [{ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'bad' } }, /rpc error/i],
  ];
  for (const [body, pattern] of invalidBodies) {
    const fetcher: typeof fetch = async (input, init) => {
      const message = JSON.parse(String(init?.body)) as JsonRpcRequest;
      const id = message.method === 'tools/list' ? 3 : 1;
      return response({ ...body, id: body.id ?? id });
    };
    await assert.rejects(() => listMcpTools({ endpoint: 'http://127.0.0.1:8787/mcp', fetcher }), pattern);
  }

  const noSession: typeof fetch = async (input, init) => {
    const message = JSON.parse(String(init?.body)) as JsonRpcRequest;
    const result = message.method === 'tools/list' ? { tools: [] } : initializeResult();
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const tools = await listMcpTools({ endpoint: 'http://127.0.0.1:8787/mcp', fetcher: noSession });
  assert.equal(tools.sessionId, null);

  const status: typeof fetch = async () => new Response('busy', { status: 500, headers: { 'mcp-session-id': 'session-1' } });
  await assert.rejects(() => listMcpTools({ endpoint: 'http://127.0.0.1:8787/mcp', fetcher: status }), /500/i);
});

test('MCP client negotiates a supported server protocol version and sends it after initialize', async () => {
  const requests: FetchCall[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    requests.push({ input, init });
    const message = JSON.parse(String(init?.body)) as JsonRpcRequest;
    if (message.method === 'initialize') {
      return response({
        jsonrpc: '2.0',
        id: 1,
        result: { ...initializeResult(), protocolVersion: '2025-06-18' },
      });
    }
    if (message.method === 'tools/list') {
      return response({ jsonrpc: '2.0', id: 3, result: { tools: [] } });
    }
    return new Response(null, { status: 202 });
  };

  const tools = await listMcpTools({ endpoint: 'http://127.0.0.1:8787/mcp', fetcher });
  assert.equal(tools.protocolVersion, '2025-06-18');
  assert.equal((requests[0].init?.headers as Record<string, string>)['mcp-protocol-version'], '2025-11-25');
  assert.deepEqual(
    requests.slice(1).map((request) => (request.init?.headers as Record<string, string>)['mcp-protocol-version']),
    ['2025-06-18', '2025-06-18'],
  );

  const unknownVersion: typeof fetch = async (input, init) => {
    const message = JSON.parse(String(init?.body)) as JsonRpcRequest;
    const result = message.method === 'initialize'
      ? { ...initializeResult(), protocolVersion: '1999-01-01' }
      : initializeResult();
    return response({ jsonrpc: '2.0', id: message.id, result });
  };
  await assert.rejects(
    () => listMcpTools({ endpoint: 'http://127.0.0.1:8787/mcp', fetcher: unknownVersion }),
    /unsupported MCP protocol version: 1999-01-01/i,
  );
});

test('MCP client parses one SSE response and enforces event and output limits', async () => {
  const fetcher: typeof fetch = async (input, init) => {
    const message = JSON.parse(String(init?.body)) as JsonRpcRequest;
    const result = message.method === 'tools/list' ? { tools: [] } : initializeResult();
    const encoded = new TextEncoder().encode(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n\n`);
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(encoded); controller.close(); },
    }), { status: 200, headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 'session-1' } });
  };
  const tools = await listMcpTools({ endpoint: 'http://127.0.0.1:8787/mcp', fetcher });
  assert.deepEqual(tools.tools, []);

  const oversized: typeof fetch = async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [] } })}\n\n`.repeat(2))); controller.close(); },
  }), { status: 200, headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 'session-1' } });
  await assert.rejects(
    () => listMcpTools({ endpoint: 'http://127.0.0.1:8787/mcp', fetcher: oversized }),
    /more than one message|event/i,
  );

  const hugeData = new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode(`data: ${'x'.repeat(1_048_577)}\n\n`)); controller.close(); },
  }), { status: 200, headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 'session-1' } });
  await assert.rejects(
    () => listMcpTools({ endpoint: 'http://127.0.0.1:8787/mcp', fetcher: async () => hugeData }),
    /event exceeds/i,
  );
});

test('MCP client returns the matching SSE message and cancels the stream', async () => {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 3, result: { tools: [] } })}\n\n`));
    },
    cancel() { cancelled = true; },
  });
  const fetcher: typeof fetch = async (input, init) => {
    const message = JSON.parse(String(init?.body)) as JsonRpcRequest;
    if (message.method === 'initialize') return response({ jsonrpc: '2.0', id: 1, result: initializeResult() });
    if (message.method === 'tools/list') {
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 'session-1' } });
    }
    return new Response(null, { status: 202 });
  };

  const tools = await listMcpTools({ endpoint: 'http://127.0.0.1:8787/mcp', fetcher });
  assert.deepEqual(tools.tools, []);
  assert.equal(cancelled, true);
});

test('MCP total timeout covers a hanging JSON body', async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0","id":1')); },
    cancel() { cancelled = true; },
  });
  const fetcher: typeof fetch = async () => new Response(body, {
    status: 200,
    headers: { 'content-type': 'application/json', 'mcp-session-id': 'session-1' },
  });

  await assert.rejects(
    () => listMcpTools({ endpoint: 'http://127.0.0.1:8787/mcp', fetcher, timeoutMs: 30 }),
    /timed out/i,
  );
  assert.equal(cancelled, true);
});

test('MCP client enforces request timeout and unauthorized tool calls', async () => {
  let started = false;
  const hanging: typeof fetch = (input, init) => {
    started = true;
    return new Promise<Response>((resolve, reject) => {
      (init?.signal as AbortSignal).addEventListener('abort', () => {
        reject(new Error('cancelled by client'));
      });
      setTimeout(() => reject(new Error('test fake did not abort in time')), 50);
    });
  };
  await assert.rejects(
    () => listMcpTools({ endpoint: 'http://127.0.0.1:8787/mcp', fetcher: hanging, timeoutMs: 20 }),
    /timed out/i,
  );
  assert.equal(started, true);

  await assert.rejects(
    () => callMcpTool({
      endpoint: 'http://127.0.0.1:8787/mcp',
      tool: 'write_config',
      arguments: {},
      allowedTools: ['read_config'],
      fetcher: async () => response(initializeResult()),
    }),
    /not in the read-only tool allowlist/i,
  );
});
