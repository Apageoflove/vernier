import type { ConversationContext } from '../chat/types.ts';

function grantKey(ctx: ConversationContext, plugin: string, revision: string, tool: string) {
  return `plugin:discovery:${JSON.stringify([ctx.conversation.id, plugin, revision, tool])}`;
}

/** Only full definitions actually returned by a search establish discovery provenance. */
export function recordDiscovery(ctx: ConversationContext, turnId: string | null, plugin: string, revision: string, names: string[]) {
  if (!turnId || ctx.turnId() !== turnId) return;
  for (const name of names) {
    const key = grantKey(ctx, plugin, revision, name);
    const origins = ctx.store.getState<string[]>(key) ?? [];
    if (!origins.includes(turnId)) ctx.store.setState(key, [...origins, turnId]);
  }
}

export function discoveryGuard(ctx: ConversationContext, name: string, args: Record<string, unknown>) {
  if (name !== 'plugin_call') return null;
  const {plugin, revision, tool} = args;
  if (ctx.turnId() && typeof plugin === 'string' && typeof revision === 'string' && typeof tool === 'string') {
    const origins = ctx.store.getState<string[]>(grantKey(ctx, plugin, revision, tool)) ?? [];
    if (origins.some(id => {
      const turn = ctx.store.getTurn(id);
      return turn?.conversationId === ctx.conversation.id && !turn.hidden;
    })) return null;
  }
  return '请先在当前分支用 plugin_discover 搜索该工具的定义';
}
