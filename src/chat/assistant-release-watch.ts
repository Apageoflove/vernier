/** Public release metadata for assistant watches. Source IDs are the only caller-controlled lookup keys. */
export const RELEASE_SOURCES = {
  'openai-codex': { label: 'OpenAI Codex', owner: 'openai', name: 'codex' },
  'gemini-cli': { label: 'Gemini CLI', owner: 'google-gemini', name: 'gemini-cli' },
  ollama: { label: 'Ollama', owner: 'ollama', name: 'ollama' },
} as const;

export type ReleaseSourceId = keyof typeof RELEASE_SOURCES;
export const RELEASE_SOURCE_IDS = Object.keys(RELEASE_SOURCES) as ReleaseSourceId[];
export const RELEASE_WATCH_ORIGIN = 'assistant:watch:release:';

export function validateReleaseSourceId(value: unknown): ReleaseSourceId {
  if (typeof value !== 'string' || !Object.hasOwn(RELEASE_SOURCES, value)) throw Error('请选择受支持的官方发布来源');
  return value as ReleaseSourceId;
}

const MAX_RELEASES = 5;
const MAX_BYTES = 1024 * 1024;
const MAX_FETCH_MS = 10_000;

async function readReleasePage(response: Response, signal: AbortSignal): Promise<unknown[]> {
  if (!response.body) throw Error('官方发布来源返回了空响应');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let bytes = 0;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BYTES) throw Error('官方发布来源响应过大');
      chunks.push(decoder.decode(value, { stream: true }));
    }
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
  let value: unknown;
  try { value = JSON.parse(chunks.join('') + decoder.decode()); }
  catch { throw Error('官方发布来源返回了无效数据'); }
  if (!Array.isArray(value)) throw Error('官方发布来源返回了无效数据');
  return value.slice(0, MAX_RELEASES);
}

function releaseMetadata(value: unknown) {
  if (value === null || typeof value !== 'object') return [];
  const { tag_name, published_at, prerelease, draft } = value as Record<string, unknown>;
  if (draft !== false || typeof prerelease !== 'boolean' || typeof tag_name !== 'string' ||
      !/^[a-z0-9][a-z0-9._+-]{0,99}$/i.test(tag_name) || typeof published_at !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(published_at) || !Number.isFinite(Date.parse(published_at))) return [];
  return [{ tag: tag_name, publishedAt: published_at, prerelease }];
}

export async function releaseWatchText(sourceId: ReleaseSourceId, signal: AbortSignal, fetcher: typeof fetch = fetch): Promise<string> {
  const { label, owner, name } = RELEASE_SOURCES[validateReleaseSourceId(sourceId)];
  const repo = `${owner}/${name}`;
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(MAX_FETCH_MS)]);
  let releases: unknown[];
  try {
    bounded.throwIfAborted();
    const response = await fetcher(`https://api.github.com/repos/${repo}/releases?per_page=${MAX_RELEASES}`, {
      method: 'GET', redirect: 'error', credentials: 'omit', signal: bounded,
      headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw Error(`官方发布来源暂不可用（HTTP ${response.status}）`);
    }
    releases = await readReleasePage(response, bounded);
    bounded.throwIfAborted();
  } catch (error) {
    signal.throwIfAborted();
    if (bounded.aborted) throw Error('读取官方发布来源超时');
    if (error instanceof Error && error.message.startsWith('官方发布来源')) throw error;
    throw Error('无法读取官方发布来源');
  }
  const rows = releases.flatMap(releaseMetadata).sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
  if (releases.length && !rows.length) throw Error('官方发布来源没有返回可识别的发布记录');
  const lines = rows.map(({ tag, publishedAt, prerelease }) =>
    `- [${tag}](https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}) · ${publishedAt}${prerelease ? ' · 预发布' : ''}`);
  return [`### ${label} · 官方发布`, ...(lines.length ? lines : ['目前没有公开发布记录。'])].join('\n');
}
