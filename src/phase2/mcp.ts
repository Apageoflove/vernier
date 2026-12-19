/** Minimal, fail-closed Streamable HTTP MCP client for loopback servers. */
import { redact } from '../security/policy.ts';

export interface JsonRpcId {
  readonly value: number | string;
}

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema: unknown;
  annotations?: Record<string, unknown>;
}

export interface McpToolListResult {
  tools: McpToolInfo[];
  sessionId: string | null;
  protocolVersion: string;
  serverInfo: { name: string; version: string };
}

export interface McpToolContent {
  type: string;
  text?: string;
  [key: string]: unknown;
}

export interface McpToolCallResult {
  content: McpToolContent[];
  isError: boolean;
  sessionId: string | null;
  protocolVersion: string;
  serverInfo: { name: string; version: string };
}

export interface ListMcpToolsOptions {
  endpoint: string;
  fetcher?: typeof fetch;
  timeoutMs?: number;
}

export interface CallMcpToolOptions extends ListMcpToolsOptions {
  tool: string;
  arguments: Record<string, unknown>;
  allowedTools: readonly string[];
}

interface McpSession {
  sessionId: string | null;
  protocolVersion: string;
  serverInfo: { name: string; version: string };
}

const clientProtocolVersion = '2025-11-25';
const supportedServerProtocolVersions = ['2025-11-25', '2025-06-18'] as const;
const clientInfo = { name: 'local-harness', version: '0.1.0' };
const defaultTimeoutMs = 8_000;
const maxEventBytes = 1_048_576;
const maxResponseBytes = 1_048_576;
const maxSseMessages = 1;

/** Initialize a loopback server and list its tools in one short-lived session. */
export async function listMcpTools(options: ListMcpToolsOptions): Promise<McpToolListResult> {
  const endpoint = validateEndpoint(options.endpoint);
  const { session, deadline } = await initialize(endpoint, options);
  const response = await sendJsonRpc(endpoint, {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/list',
  }, session, options);
  const result = await responseMessage(response, 3, deadline);
  if (!Array.isArray(result.tools)) throw new Error('tools/list result must contain a tools array');
  return {
    sessionId: session.sessionId,
    protocolVersion: session.protocolVersion,
    serverInfo: session.serverInfo,
    tools: result.tools.map((tool) => validateTool(tool, 'tools/list result')),
  };
}

/** Call one host-allowlisted read-only tool after MCP initialization. */
export async function callMcpTool(options: CallMcpToolOptions): Promise<McpToolCallResult> {
  if (typeof options.tool !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(options.tool)) {
    throw new Error('tool name must be a path-safe identifier');
  }
  if (!Array.isArray(options.allowedTools) || !options.allowedTools.includes(options.tool)) {
    throw new Error(`tool is not in the read-only tool allowlist: ${options.tool}`);
  }
  if (options.arguments === null || typeof options.arguments !== 'object' || Array.isArray(options.arguments)) {
    throw new Error('tool arguments must be an object');
  }

  const endpoint = validateEndpoint(options.endpoint);
  const { session, deadline } = await initialize(endpoint, options);
  const response = await sendJsonRpc(endpoint, {
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: {
      name: options.tool,
      arguments: options.arguments,
    },
  }, session, options);
  const result = await responseMessage(response, 4, deadline);
  if (!Array.isArray(result.content)) throw new Error('tools/call result must contain a content array');
  const content = result.content.map((item) => redactContent(item, 'tools/call content'));
  return {
    sessionId: session.sessionId,
    protocolVersion: session.protocolVersion,
    serverInfo: session.serverInfo,
    content,
    isError: result.isError === true,
  };
}

/** Perform initialize, notifications/initialized, and one requested operation. */
async function initialize(endpoint: URL, options: ListMcpToolsOptions): Promise<{ session: McpSession; deadline: number }> {
  const timeoutMs = assertTimeout(options.timeoutMs);
  const deadline = Date.now() + timeoutMs;
  const initializeResponse = await sendJsonRpc(endpoint, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: clientProtocolVersion,
      capabilities: {},
      clientInfo,
    },
  }, null, options);
  const result = await responseMessage(initializeResponse, 1, deadline);
  if (typeof result.protocolVersion !== 'string'
    || !(supportedServerProtocolVersions as readonly string[]).includes(result.protocolVersion)) {
    throw new Error(`unsupported MCP protocol version: ${String(result.protocolVersion)}`);
  }
  const serverInfo = result.serverInfo;
  if (serverInfo === null || typeof serverInfo !== 'object' || Array.isArray(serverInfo)
    || (serverInfo as Record<string, unknown>).name === undefined
    || (serverInfo as Record<string, unknown>).version === undefined) {
    throw new Error('initialize result must contain serverInfo');
  }
  const sessionIdHeader = initializeResponse.headers.get('mcp-session-id');
  if (sessionIdHeader !== null && !/^[a-zA-Z0-9._-]{1,512}$/.test(sessionIdHeader)) {
    throw new Error('initialize response has an unsafe mcp-session-id header');
  }
  const session: McpSession = {
    sessionId: sessionIdHeader,
    protocolVersion: result.protocolVersion,
    serverInfo: {
      name: String((serverInfo as Record<string, unknown>).name),
      version: String((serverInfo as Record<string, unknown>).version),
    },
  };

  const notificationResponse = await sendJsonRpc(endpoint, {
    jsonrpc: '2.0',
    method: 'notifications/initialized',
  }, session, options);
  if (notificationResponse.status !== 202) await notificationResponse.body?.cancel();
  return { session, deadline };
}

/** Send one JSON-RPC POST without redirects and enforce a bounded timeout. */
async function sendJsonRpc(
  endpoint: URL,
  message: unknown,
  session: McpSession | null,
  options: ListMcpToolsOptions,
): Promise<Response> {
  const timeoutMs = assertTimeout(options.timeoutMs);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await (options.fetcher ?? fetch)(endpoint, {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'mcp-protocol-version': session === null ? clientProtocolVersion : session.protocolVersion,
        ...(session?.sessionId !== null && session !== null ? { 'mcp-session-id': session.sessionId } : {}),
      },
      body: JSON.stringify(message),
      redirect: 'error',
      signal: controller.signal,
    });
    if (response.status < 200 || response.status >= 300) {
      await response.body?.cancel();
      throw new Error(`MCP HTTP response status ${response.status}`);
    }
    if (response.status === 202) return response;
    const sessionIdHeader = response.headers.get('mcp-session-id');
    if (sessionIdHeader !== null && session !== null && session.sessionId !== null && sessionIdHeader !== session.sessionId) {
      throw new Error('MCP response changed mcp-session-id');
    }
    const contentType = response.headers.get('content-type') ?? '';
    if (!/^application\/json\b/i.test(contentType) && !/^text\/event-stream\b/i.test(contentType)) {
      throw new Error(`unsupported MCP response content type: ${contentType || '(none)'}`);
    }
    return response;
  } catch (error) {
    if (controller.signal.aborted && !(error instanceof DOMException && error.name === 'AbortError')) {
      throw new Error(`MCP request timed out after ${timeoutMs}ms`);
    }
    if ((error as { message?: unknown } | undefined)?.message === 'MCP HTTP response status 302') {
      throw new Error('MCP endpoint returned a redirect; redirects are not allowed');
    }
    if (error instanceof DOMException && error.name === 'AbortError') throw new Error(`MCP request timed out after ${timeoutMs}ms`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** Read a JSON or SSE response and validate its JSON-RPC envelope and id. */
async function responseMessage(response: Response, expectedId: number, deadline: number): Promise<Record<string, unknown>> {
  if (response.status === 202) throw new Error('MCP request returned only HTTP 202 without a response message');
  const contentType = response.headers.get('content-type') ?? '';
  const message = /^text\/event-stream\b/i.test(contentType)
    ? await readSseMessage(response, expectedId, deadline)
    : await readJsonMessage(response, deadline);

  if (message.jsonrpc !== '2.0') throw new Error('MCP response jsonrpc must be 2.0');
  if (message.id !== expectedId) throw new Error(`MCP response id does not match request: ${JSON.stringify(message.id)}`);
  if (Object.hasOwn(message, 'error')) {
    const rpcError = message.error as { code?: unknown; message?: unknown } | null;
    throw new Error(`MCP rpc error ${String(rpcError?.code)}: ${String(rpcError?.message)}`);
  }
  if (!Object.hasOwn(message, 'result') || message.result === null || typeof message.result !== 'object' || Array.isArray(message.result)) {
    throw new Error('MCP response result must be an object');
  }
  return message.result as Record<string, unknown>;
}

async function readJsonMessage(response: Response, deadline: number): Promise<Record<string, unknown>> {
  const bytes = await readBounded(response, deadline);
  try {
    const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return parsed as Record<string, unknown>;
  } catch {
    throw new Error('MCP JSON response is malformed');
  }
}

async function readSseMessage(response: Response, expectedId: number, deadline: number): Promise<Record<string, unknown>> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error('SSE response has no body');
  const chunks: Uint8Array[] = [];
  let total = 0;
  let text = '';
  let matched: Record<string, unknown> | undefined;
  const events: { event: string; data: string }[] = [];
  try {
    while (matched === undefined) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('MCP SSE response timed out');
      let timedOut = false;
      const timeoutId = setTimeout(() => {
        timedOut = true;
        reader.cancel().catch(() => undefined);
      }, remaining);
      const { done, value } = await reader.read();
      clearTimeout(timeoutId);
      if (timedOut) throw new Error('MCP SSE response timed out');
      if (done) break;
      if (!(value instanceof Uint8Array)) throw new Error('SSE response contains a non-binary chunk');
      total += value.length;
      if (total > maxEventBytes) throw new Error(`SSE event exceeds ${maxEventBytes} bytes`);
      chunks.push(value);
      text += decoder.decode(value, { stream: true });
      const parsedEvents = parseSse(text);
      events.length = 0;
      events.push(...parsedEvents.events);
      if (parsedEvents.events.length > maxSseMessages) throw new Error(`SSE response contains more than one message: ${parsedEvents.events.length}`);
      const candidate = parsedEvents.events.find((event) => {
        try {
          const parsed = JSON.parse(event.data) as Record<string, unknown>;
          return parsed.id === expectedId;
        } catch {
          return false;
        }
      });
      if (candidate !== undefined) {
        matched = JSON.parse(candidate.data) as Record<string, unknown>;
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (matched === undefined) {
    if (Date.now() >= deadline) throw new Error('MCP SSE response timed out');
    if (events.length === 0) throw new Error('SSE response contains no message');
    throw new Error('SSE response contains no message matching the JSON-RPC id');
  }
  return matched;
}

function parseSse(text: string): { events: { event: string; data: string }[] } {
  const events: { event: string; data: string }[] = [];
  let currentData: string[] = [];
  let currentEvent = '';
  for (const line of text.split(/\r?\n/)) {
    if (line === '') {
      if (currentData.length > 0) {
        events.push({ event: currentEvent, data: currentData.join('\n') });
      }
      currentData = [];
      currentEvent = '';
      continue;
    }
    if (line.startsWith(':')) continue;
    if (line.startsWith('data:')) currentData.push(line.slice(5).trimStart());
    if (line.startsWith('event:')) currentEvent = line.slice(6).trim();
  }
  return { events };
}

async function readBounded(response: Response, deadline: number): Promise<Uint8Array> {
  if (response.body === null) throw new Error('MCP response has no body');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('MCP response timed out');
      let timedOut = false;
      const timeoutId = setTimeout(() => {
        timedOut = true;
        reader.cancel().catch(() => undefined);
      }, remaining);
      const { done, value } = await reader.read();
      clearTimeout(timeoutId);
      if (timedOut) throw new Error('MCP response timed out');
      if (done) break;
      if (!(value instanceof Uint8Array)) throw new Error('MCP response contains a non-binary chunk');
      total += value.length;
      if (total > maxResponseBytes) throw new Error(`MCP response exceeds ${maxResponseBytes} bytes`);
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

function validateEndpoint(value: string): URL {
  if (typeof value !== 'string') throw new Error('MCP endpoint must be a string');
  // URL parsing silently normalizes short IPv4 forms and "." / ".." segments, so both rules check the raw text.
  if (/^http:\/\//i.test(value) && !/^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d{1,5})?(?:[/?#]|$)/i.test(value)) {
    throw new Error('MCP endpoint must be literal 127.0.0.1 or [::1]');
  }
  const rawPath = value.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '').split(/[?#]/)[0];
  if (rawPath.split('/').some((segment) => /^(?:\.|%2e){1,2}$/i.test(segment))) {
    throw new Error('MCP endpoint pathname contains dot segments');
  }
  let endpoint: URL;
  try {
    endpoint = new URL(value);
  } catch {
    throw new Error('MCP endpoint must be a valid URL');
  }
  if (endpoint.protocol !== 'http:') throw new Error('MCP endpoint must use http');
  if (endpoint.hostname !== '127.0.0.1' && endpoint.hostname !== '[::1]') {
    throw new Error('MCP endpoint must be literal 127.0.0.1 or [::1]');
  }
  if (endpoint.username || endpoint.password) throw new Error('MCP endpoint must not contain credentials');
  if (endpoint.search || endpoint.hash) throw new Error('MCP endpoint must not contain query or fragment');
  if (endpoint.pathname !== endpoint.pathname.replaceAll('..', '')) throw new Error('MCP endpoint pathname contains dot segments');
  return endpoint;
}

function assertTimeout(value: number | undefined): number {
  if (value === undefined) return defaultTimeoutMs;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 30_000) {
    throw new Error('MCP timeoutMs must be an integer between 1 and 30000');
  }
  return value;
}

function validateTool(value: unknown, field: string): McpToolInfo {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${field} tool must be an object`);
  const tool = value as Record<string, unknown>;
  if (typeof tool.name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(tool.name)) {
    throw new Error(`${field} tool name must be a path-safe identifier`);
  }
  if (tool.inputSchema === undefined) throw new Error(`${field} tool requires inputSchema`);
  const annotations = tool.annotations === undefined
    ? undefined
    : tool.annotations as Record<string, unknown>;
  if (annotations !== undefined && (annotations === null || typeof annotations !== 'object' || Array.isArray(annotations))) {
    throw new Error(`${field} tool annotations must be an object`);
  }
  return {
    name: tool.name,
    description: typeof tool.description === 'string' ? tool.description : undefined,
    inputSchema: tool.inputSchema,
    annotations,
  };
}

function redactContent(value: unknown, field: string): McpToolContent {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${field} item must be an object`);
  const item = value as Record<string, unknown>;
  if (item.type !== 'text' || typeof item.text !== 'string') return { type: 'text', text: '' };
  return { type: 'text', text: redact(item.text) };
}
