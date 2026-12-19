/** Store named user drafts separately from active settings, authorizations and the usage ledger. */
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defaultSettings } from './store.ts';
import { parseAgentProfile } from './subagents.ts';
import { readSupervisorPolicy } from './supervisor-config.ts';
import type { ChatSettings, ChatStore } from './types.ts';

type Fields = Record<string, unknown>;
type Item = { id: string; revision: number; archived: boolean; name: string; data: Fields };

/** Keep validation failures safe for the HTTP adapter and distinguish stale drafts. */
export class SettingsResourceError extends Error {
  readonly status: number;
  /** Preserve the HTTP status without exposing store errors. */
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

/** Reject foreign fields instead of persisting an arbitrary settings or billing object. */
function fields(value: unknown, allowed: string[]): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) {
    throw new SettingsResourceError('资源字段无效');
  }
  return value as Fields;
}

/** Validate labels, identifiers and notes without reflecting their contents in errors. */
function label(value: unknown, limit = 64, blank = false): string {
  if (typeof value !== 'string' || value.length > limit || (!blank && !value.trim()) || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new SettingsResourceError('名称或内容为空、过长或含控制字符');
  }
  return blank ? value : value.trim();
}

/** Project individual leaves only. Future engine, authorization or bot fields stay private. */
function general(st: ChatSettings): Fields {
  return {
    theme: st.theme, fontSize: st.fontSize, sendKey: st.sendKey,
    composer: { whileRunning: st.composer?.whileRunning ?? 'steer' },
    engine: { turnBudgetTokens: st.engine.turnBudgetTokens },
    compaction: { enabled: st.compaction.enabled, thresholdPercent: st.compaction.thresholdPercent },
  };
}

/** Read only direct bundled markdown entries, never a path supplied by the caller. */
function roleCopy(input: unknown, previous?: Fields): Fields {
  const data = fields(input, previous ? ['description'] : ['source', 'description']);
  const description = label(data.description, 2000);
  if (previous) return { ...previous, description };
  const source = label(data.source);
  const root = new URL('./agents/', import.meta.url);
  const entry = readdirSync(root, { withFileTypes: true }).find(file => file.isFile() && file.name === source + '.md');
  if (!entry || !/^[\w.-]+$/u.test(source)) throw new SettingsResourceError('找不到内置角色');
  const file = fileURLToPath(new URL(entry.name, root));
  const profile = parseAgentProfile(readFileSync(file, 'utf8'), file, 'built-in');
  if (profile?.name !== source) throw new SettingsResourceError('内置角色来源无效');
  return { source, description, fingerprint: createHash('sha256').update(profile.body).digest('hex'),
    tools: profile.tools, skills: profile.skills, optionalSkills: profile.optionalSkills, model: profile.model };
}

/** Restrict a saved usage view to the four filters accepted by the read-only report. */
function usageView(input: unknown): Fields {
  const data = fields(input, ['days', 'model', 'agent', 'channel']);
  const days = label(data.days);
  if (!['7', '30', '90', '371'].includes(days)) throw new SettingsResourceError('用量时间范围无效');
  return { days, model: label(data.model, 300, true), agent: label(data.agent, 300, true), channel: label(data.channel, 300, true) };
}

/** Use the host's synchronous state writer. Applying a draft always belongs to the original service. */
export function createSettingsResources(store: ChatStore, settings: { get(): ChatSettings }) {
  /** Capture validated sources only. No action accepts a credential, active policy or grant. */
  function capture(kind: string, body: Fields, previous?: Fields): Fields {
    if (kind === 'role') return roleCopy(body.data, previous);
    if (kind === 'usage') return usageView(body.data);
    if (kind === 'general') return general(settings.get());
    const snapshot = readSupervisorPolicy(store);
    if (snapshot.revision === null || snapshot.revision !== body.sourceRevision) {
      throw new SettingsResourceError('策略版本已变化，请重新读取', 409);
    }
    return { ...snapshot.policy };
  }

  /** Compare the revision immediately before a synchronous single-writer mutation. */
  return function resource(action: string, body: Fields): unknown {
    const kind = label(body.kind);
    if (!['general', 'role', 'policy', 'usage'].includes(kind)) throw new SettingsResourceError('资源类别无效');
    const key = 'settings-resources:v1:' + kind;
    const items = store.getState<Item[]>(key) ?? [];
    if (!Array.isArray(items)) throw new SettingsResourceError('资源记录损坏，请保留原始数据');
    if (action === 'list') {
      fields(body, ['kind']);
      return kind === 'general' ? { items, defaults: general(defaultSettings()), current: general(settings.get()) } : { items };
    }
    const original = items.find(item => item.id === body.id);
    if (action !== 'create' && !original) throw new SettingsResourceError('资源不存在，请重新读取', 404);
    if (action === 'get') {
      fields(body, ['kind', 'id']);
      return { item: original };
    }
    if (!['create', 'update', 'copy', 'archive', 'restore', 'delete'].includes(action)) throw new SettingsResourceError('操作无效');
    const allowed = action === 'create' ? ['kind'] : ['kind', 'id', 'expectedRevision'];
    if (['create', 'update', 'copy'].includes(action)) allowed.push('name');
    if (action === 'create' || action === 'update') {
      allowed.push(kind === 'policy' ? 'sourceRevision' : kind === 'general' ? 'capture' : 'data');
    }
    fields(body, allowed);
    if (action !== 'create' && original?.revision !== body.expectedRevision) {
      throw new SettingsResourceError('资源已被修改，请重新读取后再保存', 409);
    }
    if (original && original.archived !== (action === 'restore' || action === 'delete')) {
      throw new SettingsResourceError('请先归档再删除，或先恢复再编辑');
    }
    if (action === 'delete') {
      store.setState(key, items.filter(item => item !== original));
      return { deleted: body.id };
    }
    const fresh = action === 'create' || action === 'copy';
    if (fresh && items.length >= 100) throw new SettingsResourceError('此类资源已达 100 项，请先清理归档');
    const name = label(fresh || body.name !== undefined ? body.name : original?.name);
    if (items.some(item => (fresh || item !== original) && item.name.toLowerCase() === name.toLowerCase())) {
      throw new SettingsResourceError('名称已存在，请检查归档或使用其他名称');
    }
    if (body.capture !== undefined && body.capture !== true) throw new SettingsResourceError('快照选项无效');
    const refresh = action === 'create' || body.capture || body.data !== undefined || body.sourceRevision !== undefined;
    const item: Item = {
      id: fresh ? randomUUID() : original!.id, revision: fresh ? 1 : original!.revision + 1,
      archived: action === 'archive', name,
      data: refresh ? capture(kind, body, original?.data) : original!.data,
    };
    store.setState(key, fresh ? [...items, item] : items.map(row => row === original ? item : row));
    return { item };
  };
}
