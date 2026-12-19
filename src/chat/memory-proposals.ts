import { decide as permissionDecision } from './permissions.ts';
import { Check } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/value/index.mjs';
import { Type } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs';
import { createMemoryPolicy, MemoryPolicyError, type MemoryScope } from './memory-policy.ts';
import { projectMemoryBindings, describeAudiences } from './memory-grants.ts';
import { memoryHost } from './memory-runtime.ts';
import { ownerProjectEntries, scanForStructure, scanForThreats } from './memory.ts';
import type { ChatExtension, ChatSettings, ChatStore } from './types.ts';

/** Desktop capability authentication is performed by the workbench before dispatch. */
export function memoryProposals(runtime: string, store: ChatStore, settings: () => ChatSettings) {
  const policy = createMemoryPolicy(runtime);
  function owner(id: string) {
    const conversation = store.getConversation(id);
    if (!conversation) throw Object.assign(new Error('找不到这个对话'), { status: 404 });
    const host = memoryHost(conversation, 'edit', store);
    if (!host || host.readOnly || conversation.memoryEnabled === false || !settings().learning.memory) {
      throw new MemoryPolicyError('denied', '当前对话不能审批记忆');
    }
    return { ...host, canApprove: true };
  }
  return {
    entries(id: string) {
      const conversation = store.getConversation(id);
      if (!conversation) throw Object.assign(new Error('找不到这个对话'), { status: 404 });
      const host = memoryHost(conversation, 'read', store);
      if (host?.mode !== 'coding' || !host.projectId || !host.global) throw new MemoryPolicyError('denied', '请选择项目编程对话');
      return ownerProjectEntries(runtime, `project:${host.projectId}`);
    },
    bindings: (id: string) => projectMemoryBindings(store, id),
    async list(id: string) {
      const host = owner(id);
      const labels = new Map(describeAudiences(store, host.sharedScopes).map(row =>
        [row.audience, `${row.project} ↔ ${row.channel} · ${row.account} · ${row.chat} · ${row.sender}`]));
      return (await policy.proposals(host)).map(entry => ({ ...entry, audienceLabel:
        entry.scope === 'shared:user' ? '全部助手（公开偏好）' : labels.get(entry.scope) ?? entry.scope }));
    },
    decide: (conversation: string, id: string, decision: 'approve' | 'reject', scope: string) =>
      policy.decide(owner(conversation), id, decision, scope, () => {
        const host = owner(conversation), current = store.getConversation(conversation);
        if (!current || !host.projectId || scope !== 'project:' + host.projectId) return false;
        return permissionDecision({tool:'read', args:{path:'package.json'}, project:host.projectId, mode:current.permission,
          access:'read', protectedRoots:settings().protectedRoots, runtime}).decision === 'allow';
      }),
  };
}

const proposalParameters = Type.Object({ audience: Type.Union([Type.Literal('local'), Type.String({pattern:'^shared:pair-[0-9a-f]{64}$'}), Type.Literal('all-assistants'), Type.Literal('global')]),
        type: Type.Union([Type.Literal('fact'), Type.Literal('preference'), Type.Literal('decision'), Type.Literal('lesson'), Type.Literal('state')]),
        text: Type.String({ minLength: 1, maxLength: 4096 }), supersedes: Type.Optional(Type.Array(Type.String())) });

/** Capture evidence from the running turn; only the host may assign authorship and grants. */
export function memoryProposalExtension(settings: () => ChatSettings): ChatExtension {
  return { name: 'memory-proposals', tools(ctx) {
    if (!ctx.memoryHost || !ctx.settings.learning.memory || ctx.conversation.memoryEnabled === false) return [];
    return [{ name:'memory_audiences', label:'可用记忆受众', description:'List the bound project and bot audiences for memory_propose.', parameters:Type.Object({}),
      async execute() {
        const host = ctx.memoryHost?.();
        const audiences = host ? describeAudiences(ctx.store, host.sharedScopes) : [];
        return {content:[{type:'text',text:JSON.stringify(audiences)}], details:{}};
      } }, { name: 'memory_propose', label: '提出记忆建议',
      description: 'Propose a durable note for this conversation, a specific audience returned by memory_audiences, or global memory. Only use all-assistants for a user preference explicitly intended for every assistant; owner approval is required. Supply existing same-scope IDs when replacing or contradicting notes. Global notes must quote the current user message exactly.',
      parameters: proposalParameters,
      async execute(_call, args) {
        if (!Check(proposalParameters, args)) throw new MemoryPolicyError('invalid', '记忆提案参数无效');
        const host = ctx.memoryHost?.();
        const turnId = ctx.turnId();
        const turn = turnId ? ctx.store.getTurn(turnId) : null;
        if (!host || host.readOnly || ctx.access() !== 'edit' || !turn || turn.conversationId !== ctx.conversation.id) {
          throw new MemoryPolicyError('denied', '当前轮次不能提交记忆建议');
        }
        const text = args.text.trim();
        if (scanForStructure(text) || scanForThreats(text)) throw new MemoryPolicyError('invalid', '记忆包含受限内容');
        const scope: MemoryScope = args.audience === 'global' ? 'global' : args.audience === 'all-assistants' ? 'shared:user' :
          args.audience.startsWith('shared:pair-') ? args.audience as MemoryScope :
          host.projectId ? `project:${host.projectId}` : `bot:${host.agentId}`;
        const entry = await createMemoryPolicy(ctx.runtime).submit(host, { scope, text, type: args.type,
          source_kind: text === turn.userText.trim() && ctx.conversation.origin === 'user' ? 'stated' : 'inferred',
          source_events: [turn.id], supersedes: args.supersedes }, {
          requireReview: args.audience === 'local', requireAudienceApproval: settings().learning.requireAudienceApproval,
        });
        return { content: [{ type: 'text', text: JSON.stringify({ id: entry.id, status: entry.status }) }], details: {} };
      } }];
  } };
}
