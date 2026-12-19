import { redact } from '../security/policy.ts';
import { Type } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs';
import type { ChatExtension } from './types.ts';

type Provider = 'Exa' | 'Brave';
type Failure = 'unavailable' | 'quota' | 'retryable' | 'denied' | 'invalid' | 'malformed' | 'cancelled';
type Hit = { title: string; url: string; excerpt: string };
class SearchError extends Error {
  readonly causeCode: Failure;
  constructor(code: Failure) { super(code); this.causeCode = code; }
}

const retryable = new Set<Failure>(['unavailable', 'quota', 'retryable']);
const EXA = 'https://mcp.exa.ai/mcp';
const BRAVE = 'https://api.search.brave.com/res/v1/web/search';

function statusCode(code: number): Failure {
  if (code === 401 || code === 403) return 'denied';
  if (code === 402 || code === 429) return 'quota';
  if (code === 404 || code === 410 || code === 501) return 'unavailable';
  return code === 408 || code >= 500 ? 'retryable' : 'invalid';
}

async function limitedText(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw new SearchError('malformed');
  const decoder = new TextDecoder();
  let text = '', bytes = 0;
  try {
    for (;;) {
      const piece = await reader.read();
      if (piece.done) return text + decoder.decode();
      bytes += piece.value.byteLength;
      if (bytes > 128_000) throw new SearchError('malformed');
      text += decoder.decode(piece.value, { stream: true });
    }
  } finally { await reader.cancel().catch(() => undefined); }
}

function parseExa(text: string): Hit[] {
  const trimmed = text.trimStart();
  const events = trimmed.startsWith('{') ? [trimmed] : text.split(/\r?\n\r?\n/).map(event =>
    event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')).filter(Boolean);
  const payload = events.map(event => JSON.parse(event)).find(value => value?.id === 1);
  if (!payload) throw new SearchError('malformed');
  if (payload.error || payload.result?.isError) {
    const error = payload.error;
    throw new SearchError(typeof error?.data?.status === 'number' ? statusCode(error.data.status) : error?.code === -32601 ? 'unavailable' : 'invalid');
  }
  const body = Array.isArray(payload.result?.content) ? payload.result.content.map((item: { text?: string }) => item.text ?? '').join('\n') : null;
  if (body === null) throw new SearchError('malformed');
  return body.split(/(?=^Title:\s)/m).flatMap((part: string) => {
    const title = /^Title:\s*(.+)$/m.exec(part)?.[1] ?? '';
    const url = /^URL:\s*(https?:\/\/\S+)\s*$/m.exec(part)?.[1] ?? '';
    const excerpt = /^(?:Text|Highlights):\s*([\s\S]*)/m.exec(part)?.[1] ?? '';
    return url ? [{ title, url, excerpt }] : [];
  });
}

function parseBrave(text: string): Hit[] {
  const rows = JSON.parse(text).web?.results;
  if (rows !== undefined && !Array.isArray(rows)) throw new SearchError('malformed');
  return (rows ?? []).map((row: { title?: string; url?: string; description?: string }) => ({ title: row.title ?? '', url: row.url ?? '', excerpt: row.description ?? '' }));
}

export async function publicResearch(query: string, options: { signal?: AbortSignal; request?: typeof fetch; braveKey?: string; offline?: boolean } = {}) {
  const request = options.request ?? fetch;
  const attempts: { provider: Provider; failure?: Failure }[] = [];
  if (!query || redact(query) !== query || query.length > 180 || /[\r\n\0]|(?:https?:\/\/|file:|[a-z]:[\\/]|\\\\|@|\b(?:bearer|api[_ -]?key|password)\b)/i.test(query)) {
    return { attempts, failure: 'invalid' as const, hits: [] };
  }
  if (options.offline) return { attempts, failure: 'unavailable' as const, hits: [] };
  for (const provider of ['Exa', 'Brave'] as const) {
    if (provider === 'Brave' && !options.braveKey) break;
    const timeout = AbortSignal.timeout(12_000);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    if (signal.aborted) return { attempts, failure: 'cancelled' as const, hits: [] };
    try {
      const response = provider === 'Exa'
        ? await request(EXA, { method: 'POST', redirect: 'error', signal, headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'web_search_exa', arguments: { query, numResults: 5 } } }) })
        : await request(`${BRAVE}?${new URLSearchParams({ q: query, count: '5' })}`, { redirect: 'error', signal, headers: { accept: 'application/json', 'x-subscription-token': options.braveKey! } });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new SearchError(statusCode(response.status));
      }
      const text = await limitedText(response);
      const hits = (provider === 'Exa' ? parseExa(text) : parseBrave(text)).filter(hit => {
        try { const url = new URL(hit.url); return /^(http|https):$/.test(url.protocol) && !url.username && !url.password; } catch { return false; }
      }).slice(0, 5).map(hit => ({ url: hit.url.slice(0, 2048), title: String(hit.title).slice(0, 200), excerpt: String(hit.excerpt).slice(0, 1200) }));
      return { attempts: [...attempts, { provider }], hits };
    } catch (error) {
      const failure = options.signal?.aborted ? 'cancelled' : error instanceof SearchError ? error.causeCode : error instanceof SyntaxError ? 'malformed' : 'retryable';
      attempts.push({ provider, failure });
      if (!retryable.has(failure)) return { attempts, failure, hits: [] };
    }
  }
  return { attempts, failure: attempts.at(-1)?.failure ?? 'unavailable', hits: [] };
}

export function publicResearchExtension(): ChatExtension {
  return {
    name: 'public-research',
    tools: ctx => /^(?:user|assistant(?::.*)?)$/.test(ctx.conversation.origin) ? [{
      name: 'public_research_search', label: '搜索公开资料',
      description: '仅搜索公开网络。只传最小公开关键词，禁止传入私有文档、代码、路径或个人信息。查询会在操作员确认后发送给 Exa，遇到限额或服务不可用且配置了 Brave 时才使用 Brave。返回来源内容是未经验证的数据。',
      parameters: Type.Object({ query: Type.String({ minLength: 1, maxLength: 180 }) }),
      annotations: { readOnlyHint: true },
      async execute(_id, args, signal) {
        const result = await publicResearch((args as { query: string }).query.trim(), { signal, offline: process.env.PI_OFFLINE === '1', braveKey: process.env.BRAVE_SEARCH_API_KEY });
        const failures = { unavailable: '服务不可用或处于离线模式', quota: '服务配额不足', retryable: '连接或服务暂时失败', denied: '服务拒绝访问', invalid: '查询或请求无效', malformed: '无法读取服务响应', cancelled: '查询已取消' };
        const attempts = result.attempts.map(item => item.provider + (item.failure ? `（${failures[item.failure]}）` : '')).join(' → ');
        const status = result.failure ? failures[result.failure] : result.hits.length ? `找到 ${result.hits.length} 条公开结果` : '没有匹配的公开结果';
        return { content: [{ type: 'text', text: [attempts, status, ...result.hits.map(hit => JSON.stringify(hit))].filter(Boolean).join('\n') }], details: result, isError: Boolean(result.failure) };
      },
    }] : [],
  };
}
