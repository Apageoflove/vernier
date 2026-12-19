/** POST /api/chat/knowledge/originals after the host resolves the local session and project. */
import { Buffer } from 'node:buffer';
import { MAX_KNOWLEDGE_BYTES } from './knowledge-markdown.ts';
import { KnowledgeError, type KnowledgeContext, type KnowledgeScope, type KnowledgeService } from './knowledge.ts';

/** The shared host handler maps this code to HTTP 400. */
function invalid(): never {
  throw new KnowledgeError('invalid-input', '无效的栏目或原件参数。');
}

/** Avoid disclosing whether a missing, expired or inaccessible version exists. */
function available<T>(value: T | null): T {
  if (value === null) throw new KnowledgeError('not-found', '原件不可用或已过期，请刷新后重试。');
  return value;
}

/** Buffer.from accepts malformed data, so require a bounded, canonical round trip. */
function decode(value: unknown) {
  if (typeof value !== 'string' || value.length > Math.ceil(MAX_KNOWLEDGE_BYTES / 3) * 4 || value.length % 4 !== 0) return invalid();
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length > MAX_KNOWLEDGE_BYTES || bytes.toString('base64') !== value) return invalid();
  return bytes;
}

/** Return only JSON values. Caller supplies the verified context and handles KnowledgeError. */
export function knowledgeOriginalsAction(service: KnowledgeService, context: KnowledgeContext, body: Record<string, unknown>) {
  /** Session and project selectors have already been checked by the existing host route. */
  function only(...fields: string[]) {
    const keys = new Set(['op', 'sessionId', 'projectId', ...fields]);
    if (Object.keys(body).some(key => !keys.has(key))) invalid();
  }
  /** Reject coercion of IDs and token values from arbitrary JSON. */
  function string(key: string): string {
    const value = body[key];
    return typeof value === 'string' && value.trim() ? value : invalid();
  }
  /** Require the revision seen by the user for replacement and destructive edits. */
  function number(key: string): number {
    const value = body[key];
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : invalid();
  }
  /** Consent is never inferred from a truthy string or inherited from previous bytes. */
  function extraction(required = false) {
    if (!required && body.extractText === undefined) return false;
    return typeof body.extractText === 'boolean' ? body.extractText : invalid();
  }
  const scope = body.scope as KnowledgeScope | undefined;
  switch (body.op) {
    case 'list':
      only();
      return { libraries: service.listLibraries(context), items: service.list(context) };
    case 'createLibrary':
      only('name', 'scope');
      return service.createLibrary(context, { name: string('name'), scope });
    case 'updateLibrary':
      only('id', 'name', 'scope', 'expectedRevision');
      if (body.name === undefined && scope === undefined) return invalid();
      return service.updateLibrary(context, string('id'), { name: body.name === undefined ? undefined : string('name'),
        scope, expectedRevision: number('expectedRevision') });
    case 'removeLibrary':
      only('id', 'expectedRevision');
      return service.removeLibrary(context, string('id'), number('expectedRevision'));
    case 'import':
      only('filename', 'libraryId', 'base64', 'scope', 'category', 'tags', 'authority', 'extractText');
      return service.importOriginal(context, {
        filename: string('filename'), bytes: decode(body.base64), scope, extractText: extraction(),
        libraryId: body.libraryId === undefined ? undefined : string('libraryId'),
        category: body.category === undefined ? undefined : string('category'),
        tags: body.tags as string[] | undefined, authority: body.authority as 'reference' | 'authoritative' | undefined,
      });
    case 'replace':
      only('id', 'filename', 'base64', 'expectedRevision', 'extractText');
      return service.replaceOriginal(context, string('id'), {
        filename: string('filename'), bytes: decode(body.base64), extractText: extraction(), expectedRevision: number('expectedRevision'),
      });
    case 'rebuildText':
      only('id', 'expectedRevision', 'extractText');
      return service.rebuildText(context, string('id'), { expectedRevision: number('expectedRevision'), extractText: extraction(true) });
    case 'readSection':
      only('documentId', 'version', 'sectionId');
      return available(service.read(context, { documentId: string('documentId'), version: number('version'), sectionId: string('sectionId') }));
    case 'preview':
    case 'ticket': {
      only('documentId', 'version');
      const ref = { documentId: string('documentId'), version: number('version') };
      return body.op === 'preview' ? available(service.previewOriginal(context, ref)) : available(service.issueOriginalTicket(context, ref));
    }
    case 'read': {
      only('token');
      const { document, bytes } = available(service.redeemOriginalTicket(context, string('token')));
      return { document, base64: bytes.toString('base64') };
    }
    default: return invalid();
  }
}
