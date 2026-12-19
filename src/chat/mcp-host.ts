import { redact } from '../security/policy.ts';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { minimalChildEnv } from './child-env.ts';
import { McpClient, StdioTransport, StreamableHttpTransport } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-mcp/dist/index.js';

export type McpEndpoint = { command: string; args: string[]; env?: Record<string, string> } | { url: string; headers?: Record<string, string> };
type Invocation = { name: string; args: Record<string, unknown>; beforeCall?: () => void };

/** Each discovery or invocation owns one connection. Revocation aborts operations for that registration. */
export class McpHost {
  private failures = new Map<string,string>();
  failure(id:string) {return this.failures.get(id) ?? '';}
  private active = new Map<AbortController, string>();
  private pending = new Set<Promise<unknown>>();
  private closed = false;
  stop(id: string) { this.failures.delete(id); for (const [controller, key] of this.active) if (key === id) controller.abort(); }
  async close() {
    this.closed = true;
    for (const controller of this.active.keys()) controller.abort();
    await Promise.allSettled(this.pending);
  }
  run(id: string, endpoint: McpEndpoint, cwd: string, invocation?: Invocation, signal?: AbortSignal, timeout = 20000) {
    if (this.closed) throw new Error('MCP host 已关闭');
    const controller = new AbortController();
    this.active.set(controller, id);
    const deadline = AbortSignal.any([controller.signal, AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]);
    const operation = this.exchange(id, endpoint, cwd, invocation, deadline, timeout).finally(() => {
      this.active.delete(controller);
      this.pending.delete(operation);
    });
    this.pending.add(operation);
    return operation;
  }
  private async exchange(id:string, endpoint: McpEndpoint, cwd: string, invocation: Invocation | undefined, signal: AbortSignal, timeout: number) {
    signal.throwIfAborted();
    // Secrets are stripped and the temp/cache locations are forced onto the F drive; the endpoint adds its own.
    // The MCP scratch directory stays inside the runtime the caller supplied, so a per-session server keeps its own
    // temp files while still never touching the system drive.
    const tmp = join(cwd, 'tmp');
    mkdirSync(tmp, { recursive: true });
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(minimalChildEnv({ PATH: process.env.PATH ?? '', HOME: cwd, USERPROFILE: cwd }))) {
      if (value !== undefined) env[key] = value;
    }
    Object.assign(env, { TEMP: tmp, TMP: tmp, TMPDIR: tmp });
    if ('url' in endpoint) {
      const url = new URL(endpoint.url);
      if (url.username || url.password || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1','localhost','[::1]'].includes(url.hostname)))) throw new Error('MCP 地址必须使用 HTTPS 或回环 HTTP');
    }
    const transport = 'command' in endpoint
      ? new StdioTransport({ command: endpoint.command, args: endpoint.args, env: { ...env, ...endpoint.env }, cwd, inheritEnv: false, closeTimeoutMs: 500, maxMessageBytes: 1048576 })
      : new StreamableHttpTransport({ ...endpoint, openGetStream: false, maxMessageBytes: 1048576, fetch: (url, init) => fetch(url, { ...init, redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(timeout), ...(init?.signal ? [init.signal] : [])]) }) });
    const client = new McpClient({ name: 'zhiheng', version: '1', requestTimeoutMs: timeout });
    let closing: Promise<void> | undefined;
    const close = () => closing ??= client.close();
    const abort = () => { void close().catch(() => {}); };
    signal.addEventListener('abort', abort, { once: true });
    try {
      await client.connect(transport);
      signal.throwIfAborted();
      if (!invocation) return { tools: await client.listTools({ signal }) };
      invocation.beforeCall?.();
      const result = await client.callTool(invocation.name, invocation.args, { signal });
      return { structuredContent: result.structuredContent, content: result.content, isError: result.isError === true };
    } catch(error) {
      if (invocation?.beforeCall) {
        this.failures.set(id, '媒体请求未获确认，请查看请求回执');
        throw new Error('媒体请求未获确认');
      }
      const raw=transport instanceof StdioTransport ? transport.stderr : '';
      const fallback=signal.aborted ? '连接已取消或超时' : (error instanceof Error ? error.message : 'MCP 连接失败');
      let log=redact(raw.trim() ? raw : fallback).replace(/(Bearer\s+)[^\s,;]+/gi,'$1[REDACTED]');
      for(const secret of Object.values('command' in endpoint ? endpoint.env ?? {} : endpoint.headers ?? {})) {
        if(secret.length>=4) log=log.split(secret).join('[REDACTED]');
      }
      if ('headers' in endpoint) {
        const authorization = new Headers(endpoint.headers).get('authorization');
        const bearer = authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
        if (bearer) log = log.split(bearer).join('[REDACTED]');
      }
      if(!signal.aborted || signal.reason?.name==='TimeoutError') this.failures.set(id,log.trimEnd().split(/\r?\n/).slice(-50).join('\n').slice(-16384));
      throw new Error(signal.aborted ? 'MCP 连接已取消或超时' : 'MCP 连接或请求失败，请在插件设置中查看最近错误日志',{cause:error});
    } finally {
      signal.removeEventListener('abort', abort);
      await close();
    }
  }
}
