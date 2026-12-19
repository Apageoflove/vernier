import { directedAudiences, verifiedMemoryBot } from './memory-grants.ts';
import type { MemoryIdentity } from './memory-policy.ts';
import type { ChatStore, Conversation } from './types.ts';

export function memoryHost(conversation: Conversation, access: 'read' | 'edit', store?: ChatStore): MemoryIdentity | null {
  const origin = conversation.origin ?? 'user';
  const directed = store ? directedAudiences(store, conversation) : [];
  const common = { sharedScopes: ['user', ...directed],
    hasDirectedAudience: (id: string) => !!store && directedAudiences(store, conversation).includes(id), readOnly: access === 'read' };
  if (origin === 'user') return { ...common, projectId: conversation.project, agentId: 'coding', mode: 'coding', global: true };
  if (origin.startsWith('assistant:maus-room:')) return { ...common, agentId: origin, mode: 'room', sharedOnly: true, preferencesOnly: true, readOnly: true };
  if (origin.startsWith('assistant:')) return { ...common, agentId: 'assistant', mode: 'assistant' };
  if (origin.startsWith('bot:')) {
    const principal = store ? verifiedMemoryBot(store, conversation) : undefined;
    if (!principal) return null;
    return { ...common, agentId: 'im-' + principal, mode: 'bot' };
  }
  if (origin.startsWith('cron:')) return { ...common, sharedScopes: [], agentId: origin, mode: 'cron' };
  return null;
}
