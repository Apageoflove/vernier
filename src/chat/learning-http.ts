/** Routes for memory entries, undo, learning runs, manual review and read-only import (/api/chat/memory/*, /api/chat/learning/*). */
import type { IncomingMessage } from 'node:http';
import type { LearningRun } from './learning.ts';
import type { ChatEngine } from './types.ts';
import type { EntryChange, EntryChangeResult, MemoryTarget, TargetView } from './memory.ts';
import { explicitImportRoots, type ImportRoots, type ImportItem, type ImportItemResult, type ImportSource } from './memory-import.ts';
import type { ReviewResult } from './review.ts';

type MaybePromise<T> = T | Promise<T>;
type Body = Record<string, unknown>;
export type ReplayRequest = { conversationId:string } & (
  { action:'view'|'enable'|'disable'|'replay' } | { action:'revoke'; id:string }
);

/** Services behind the learning routes; `createChatStack` builds one per runtime. */
export type LearningService = {
  replay?(input:ReplayRequest): MaybePromise<unknown>;
  localSend?<T>(conversationId:string,fn:()=>Promise<T>):Promise<T>;
  entries(): MaybePromise<Record<MemoryTarget, TargetView>>;
  change(target: MemoryTarget, change: EntryChange): Promise<EntryChangeResult>;
  undo(target?: MemoryTarget): Promise<{ ok: boolean; target?: MemoryTarget; at?: string; message: string }>;
  runs(limit: number): MaybePromise<LearningRun[]>;
  reviewNow(conversationId?: string): Promise<ReviewResult & { conversationId: string | null }>;
  importScan(roots: ImportRoots): MaybePromise<ImportSource[]>;
  importApply(items: ImportItem[]): Promise<ImportItemResult[]>;
  reviewTokens7d?(): number;
  reviewEnabled(): boolean;
};

export type LearningHelpers = {
  readJson(limit?: number): Promise<Body>;
  send(result: unknown): Promise<void>;
  call<T>(operation: () => T | Promise<T>): Promise<T>;
  fail(status: 400 | 404 | 405 | 409 | 413, message: string): never;
};

const targets: readonly MemoryTarget[] = ['memory', 'user'];
const maxEntryChars = 20_000;

/** Only after the workbench server verified its bearer capability. Ignore client-supplied forwarding headers. */
function localOperator(request:IncomingMessage) {
  return ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(request.socket?.remoteAddress ?? '')
    && /^Bearer \S+$/.test(request.headers.authorization ?? '');
}

/** For the already authenticated HTTP send route only. Other sends still execute, without collection authority. */
export function sendWithLocalLearning(
  ctx:{engine:Pick<ChatEngine,'isBusy'|'send'>;learning?:Pick<LearningService,'localSend'>},
  request:IncomingMessage,id:string,message:Parameters<ChatEngine['send']>[1],
) {
  const send = ()=>ctx.engine.send(id,message);
  if (!ctx.learning?.localSend || request.method!=='POST' || !localOperator(request)
    || message.questionId!==undefined || message.planAction!==undefined || /^\s*\/plan(?:\s|$)/u.test(message.text)
    || message.delivery==='followUp' || message.mode==='queue' || ctx.engine.isBusy?.(id) !== false) return send();
  return ctx.learning.localSend(id,send);
}

/** True for paths owned by this router. */
export function isLearningPath(pathname: string): boolean {
  return pathname.startsWith('/api/chat/memory/') || pathname.startsWith('/api/chat/learning/');
}

/** Handle one request already accepted by the server; resolves false when no route matches. */
export async function handleLearningRequest(service: LearningService, pathname: string, method: string, request: IncomingMessage, h: LearningHelpers): Promise<boolean> {
  const only = (body: Body, allowed: readonly string[]) => { for (const key of Object.keys(body)) if (!allowed.includes(key)) h.fail(400, `unexpected body field: ${key}`); };
  const str = (value: unknown, name: string, max: number, min = 0): string => {
    if (typeof value !== 'string') h.fail(400, `${name} must be a string`);
    if (value.length > max) h.fail(400, `${name} is too long`);
    if (value.length < min) h.fail(400, `${name} must not be empty`);
    return value;
  };
  const target = (value: unknown): MemoryTarget => {
    if (typeof value !== 'string' || !targets.includes(value as MemoryTarget)) h.fail(400, 'target must be memory or user');
    return value as MemoryTarget;
  };
  const hash = (value: unknown) => { const v = str(value, 'hash', 64, 1); if (!/^[0-9a-f]{8,64}$/.test(v)) h.fail(400, 'hash must be hex'); return v; };
  const need = (allowed: string) => { if (method !== allowed) h.fail(405, 'method not allowed'); };
  const view = async () => ({ targets: await h.call(() => service.entries()), reviewEnabled: service.reviewEnabled(), lastRun: (await h.call(() => service.runs(1)))[0] ?? null });
  const reply = async (result: EntryChangeResult) => {
    if (!result.ok) h.fail(result.status, result.message);
    await h.send({ ok: true, changed: result.changed, ...(await view()) });
  };

  switch (pathname) {
    case '/api/chat/learning/replay': {
      need('POST');
      // The workbench server already compared the capability. Never accept a paired-device route here.
      if (!localOperator(request)) h.fail(404,'本机操作不可用');
      const body = await h.readJson(1024);
      const {conversationId,action,id} = body;
      if (typeof conversationId !== 'string' || !/^[\w.-]{1,200}$/.test(conversationId)
        || (action !== 'view' && action !== 'enable' && action !== 'disable' && action !== 'replay' && action !== 'revoke')
        || Object.keys(body).length !== (action === 'revoke' ? 3 : 2)
        || (action === 'revoke' && (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)))) h.fail(400,'回放参数无效');
      if (!service.replay) h.fail(404,'回放不可用');
      let result:unknown;
      try {
        result = await service.replay(action === 'revoke' ? {conversationId,action,id:id as string} : {conversationId,action});
      } catch { h.fail(409,'项目不可用、权限已变化或回放校验失败'); }
      await h.send(result);
      return true;
    }
    case '/api/chat/memory/entries': {
      if (method === 'GET') { await h.send(await view()); return true; }
      need('POST');
      const body = await h.readJson();
      only(body, ['target', 'text']);
      await reply(await h.call(() => service.change(target(body.target), { kind: 'add', text: str(body.text, 'text', maxEntryChars, 1) })));
      return true;
    }
    case '/api/chat/memory/undo': {
      need('POST');
      const body = await h.readJson();
      only(body, ['target']);
      const result = await h.call(() => service.undo(body.target === undefined ? undefined : target(body.target)));
      if (!result.ok) h.fail(409, result.message);
      await h.send({ ...result, ...(await view()) });
      return true;
    }
    case '/api/chat/memory/import/scan': {
      need('POST');
      const body = await h.readJson(4096);
      only(body, ['kind', 'directory']);
      const roots = explicitImportRoots(body.kind, body.directory);
      if (!roots) h.fail(400, '请选择来源类型并提供该来源的有效绝对目录。');
      await h.send({ sources: await h.call(() => service.importScan(roots)) });
      return true;
    }
    case '/api/chat/memory/import/apply': {
      need('POST');
      const body = await h.readJson(4 * 1024 * 1024);
      only(body, ['items']);
      if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 500) h.fail(400, 'items must be an array of 1 to 500 entries');
      const items = body.items.map((raw, index): ImportItem => {
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) h.fail(400, `items[${index}] must be an object`);
        const item = raw as Body;
        only(item, ['text', 'target', 'sourcePath']);
        const out: ImportItem = { text: str(item.text, 'text', maxEntryChars, 1), target: target(item.target) };
        if (item.sourcePath !== undefined) out.sourcePath = str(item.sourcePath, 'sourcePath', 4000);
        return out;
      });
      const results = await h.call(() => service.importApply(items));
      await h.send({ results, ...(await view()) });
      return true;
    }
    case '/api/chat/learning/runs': {
      need('GET');
      const raw = new URL(request.url ?? '/', 'http://127.0.0.1').searchParams.get('limit');
      let limit = 50;
      if (raw !== null) {
        if (!/^\d{1,3}$/.test(raw) || Number(raw) < 1 || Number(raw) > 200) h.fail(400, 'limit must be an integer from 1 to 200');
        limit = Number(raw);
      }
      await h.send({ runs: await h.call(() => service.runs(limit)), reviewTokens7d: service.reviewTokens7d?.(), reviewEnabled: service.reviewEnabled() });
      return true;
    }
    case '/api/chat/learning/review': {
      need('POST');
      const body = await h.readJson();
      only(body, ['conversationId']);
      const id = body.conversationId === undefined || body.conversationId === null ? undefined : str(body.conversationId, 'conversationId', 200, 1);
      await h.send(await h.call(() => service.reviewNow(id)));
      return true;
    }
  }

  const entry = /^\/api\/chat\/memory\/entries\/(memory|user)\/(\d{1,4})$/.exec(pathname);
  if (entry) {
    const t = entry[1] as MemoryTarget;
    const index = Number(entry[2]);
    if (method === 'PATCH') {
      const body = await h.readJson();
      only(body, ['hash', 'text']);
      await reply(await h.call(() => service.change(t, { kind: 'edit', index, hash: hash(body.hash), text: str(body.text, 'text', maxEntryChars, 1) })));
      return true;
    }
    need('DELETE');
    const body = await h.readJson();
    only(body, ['hash']);
    await reply(await h.call(() => service.change(t, { kind: 'delete', index, hash: hash(body.hash) })));
    return true;
  }
  return false;
}
