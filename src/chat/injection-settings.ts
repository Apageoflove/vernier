import { createHash } from 'node:crypto';
import type { ChatStore } from './types.ts';

export const promptInjectionControls = [
  { key: 'hook:SessionStart', label: '会话启动附注' },
  { key: 'hook:UserPromptSubmit', label: '提交消息附注' },
  { key: 'skills:index', label: '技能索引' },
  { key: 'skills:activation', label: '附加的技能正文' },
] as const;

export function memoryInjectionKey(conversationId: string, scope: string, id: string): string {
  return 'memory:' + createHash('sha256').update(JSON.stringify([conversationId, scope, id])).digest('hex');
}

export function injectionSettings(store: ChatStore, conversationId: string): Set<string> {
  return new Set(store.getState<string[]>(`chat:injection-opt-outs:${conversationId}`) ?? []);
}

export function setInjectionEnabled(store: ChatStore, conversationId: string, disabled: Set<string>, key: string, enabled: boolean) {
  if (enabled) disabled.delete(key);
  else disabled.add(key);
  store.setState(`chat:injection-opt-outs:${conversationId}`, [...disabled]);
}
