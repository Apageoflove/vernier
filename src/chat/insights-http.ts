/** Routes /api/chat/insights/<section>[/<action>] to the section services registered in ./insights/index.ts. */
import type { IncomingMessage } from 'node:http';
import type { ChatHttpHelpers } from './http.ts';

type MaybePromise<T> = T | Promise<T>;
export type InsightsSection = {
  /** GET /api/chat/insights/<section>[?query] */
  get?(query: URLSearchParams): MaybePromise<unknown>;
  /** POST /api/chat/insights/<section>/<action> */
  post?(action: string, body: Record<string, unknown>): MaybePromise<unknown>;
};
export type InsightsService = { sections: Readonly<Record<string, InsightsSection>> };

const pattern = /^\/api\/chat\/insights\/([a-z][a-z-]{0,39})(?:\/([a-z][a-z-]{0,39}))?$/;
const bodyLimit = 256 * 1024;

export const isInsightsPath = (pathname: string) => pathname.startsWith('/api/chat/insights/');

export async function handleInsightsRequest(service: InsightsService | undefined, pathname: string, method: string,
  request: IncomingMessage, h: ChatHttpHelpers): Promise<boolean> {
  const match = pattern.exec(pathname);
  if (!match) return false;
  if (!service) h.fail(404, '洞察服务不可用');
  const section = Object.hasOwn(service.sections, match[1]!) ? service.sections[match[1]!] : undefined;
  if (!section) h.fail(404, '没有这个分区');
  const action = match[2];
  if (!action) {
    if (method !== 'GET' || !section.get) h.fail(405, 'method not allowed');
    const query = new URL(request.url ?? '/', 'http://127.0.0.1').searchParams;
    await h.send(await h.call(() => section.get!(query)));
    return true;
  }
  if (method !== 'POST' || !section.post) h.fail(405, 'method not allowed');
  const body = await h.readJson(bodyLimit);
  await h.send(await h.call(() => section.post!(action, body)));
  return true;
}
