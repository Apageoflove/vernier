/** Parse authenticated workbench scopes, operator commands and mission replay cursors. */
import type { ChatHttpHelpers } from './http.ts';
import { missionOperator, type MissionControl } from './mission-control.ts';
import type { MissionCursor, MissionScope } from './mission-control-projection.ts';
import type { LiveCursor } from './mission-live.ts';
import type { EventBus } from './types.ts';

/** Restrict transport data to the fields that the host actually interprets. */
function fields(raw: unknown, names: string[], h: ChatHttpHelpers): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(key => !names.includes(key))) {
    h.fail(400, '中台请求字段无效');
  }
  return raw as Record<string, unknown>;
}

/** Session and project scopes without an anchor select an empty view. */
function scopeOf(raw: unknown, h: ChatHttpHelpers): MissionScope {
  const { scope, conversationId, projectId } = fields(raw, ['scope', 'conversationId', 'projectId'], h);
  if (scope !== 'session' && scope !== 'project' && scope !== 'all') return h.fail(400, '中台范围无效');
  if (conversationId !== undefined && (scope === 'all' || typeof conversationId !== 'string' || !/^[\w.:-]{1,200}$/.test(conversationId))) return h.fail(400, '会话无效');
  if (projectId !== undefined && (scope !== 'project' || conversationId !== undefined || typeof projectId !== 'string' || !/^[\w.:-]{1,200}$/.test(projectId))) return h.fail(400, '项目无效');
  return { scope, ...(typeof conversationId === 'string' && { conversationId }), ...(typeof projectId === 'string' && { projectId }) };
}

/** The normal server dispatcher has already admitted the local operator. */
export async function missionRequest(service: MissionControl | undefined, path: string, method: string, h: ChatHttpHelpers) {
  const base = '/api/chat/mission-control';
  if (path !== base && path !== `${base}/actions`) return false;
  if (!service) return h.fail(404, '中台未连接');
  if (method !== 'POST') return h.fail(405, 'method not allowed');
  const body = await h.readJson(96 * 1024);
  if (path === base) await h.send(service.project(missionOperator, scopeOf(body, h)));
  else {
    const { scope, command } = fields(body, ['scope', 'command'], h);
    const result = await service.act(service.scopedAccess(missionOperator, scopeOf(scope, h)), command);
    if (result.status === 'invalid') return h.fail(400, result.status);
    if (result.status === 'forbidden') return h.fail(403, result.status);
    if (result.status === 'stale' || result.status === 'conflict') return h.fail(409, result.status);
    await h.send(result);
  }
  return true;
}

/** A tagged resume request uses the same transport, backpressure budget and reconnect loop as chat events. */
export function missionSubscription(service: MissionControl | undefined, bus: EventBus, raw: unknown, h: ChatHttpHelpers) {
  const input = fields(raw, ['mission', 'cursor', 'live'], h);
  const scope = scopeOf(input.mission, h);
  if (!service) return h.fail(404, '中台未连接');
  if (input.live !== undefined && typeof input.live !== 'boolean') return h.fail(400, '中台订阅模式无效');
  let cursor: MissionCursor | undefined;
  let liveCursor: LiveCursor | undefined;
  if (input.cursor !== undefined && input.cursor !== null) {
    const previous = fields(input.cursor, ['generation', 'watermark', 'scope', ...(input.live ? ['aclVersion'] : [])], h);
    if (typeof previous.generation !== 'string' || previous.generation.length > 100 || typeof previous.scope !== 'string'
      || previous.scope.length > 100 || typeof previous.watermark !== 'number' || !Number.isSafeInteger(previous.watermark)) return h.fail(400, '游标无效');
    cursor = { generation: previous.generation, watermark: previous.watermark, scope: previous.scope };
    if (input.live && previous.aclVersion !== undefined) {
      if (typeof previous.aclVersion !== 'string' || previous.aclVersion.length > 100) return h.fail(400, '游标授权版本无效');
      liveCursor = { ...cursor, aclVersion: previous.aclVersion };
    }
  }
  // Legacy cursors have no ACL binding and therefore force a fresh live snapshot.
  if (input.live === true) return (write: (value: unknown, retryPage?: () => void) => unknown, stop: () => void) =>
    service.subscribeLive(missionOperator, scope, liveCursor, write, stop);
  return (write: (value: unknown) => void, stop: () => void) => {
    let timer: NodeJS.Immediate | undefined;
    const flush = () => {
      timer = undefined;
      const result = service.project(missionOperator, scope, cursor);
      cursor = result.cursor;
      if (result.kind === 'snapshot' || result.rows.length) write(result);
    };
    const off = bus.subscribe(event => {
      if (timer || event.visibility === 'private') return;
      if (!['conversation', 'conversation_deleted', 'turn', 'tool_slow', 'tool_skipped', 'automation_changed', 'block'].includes(event.type)
        && !event.type.startsWith('steer_')) return;
      if (event.type === 'block' && !['approval', 'question', 'tool', 'subagent', 'error'].includes(event.block.kind)) return;
      timer = setImmediate(() => { try { flush(); } catch { stop(); } });
    });
    const cleanup = () => { if (timer) clearImmediate(timer); off(); };
    try { flush(); } catch (error) { cleanup(); throw error; }
    return cleanup;
  };
}
