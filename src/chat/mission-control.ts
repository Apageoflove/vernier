/** Versioned operator actions shared by the local workbench and admitted channel gateways. */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { pathKey } from '../platform.ts';
import { createMissionProjection, type MissionScope } from './mission-control-projection.ts';
import { createMissionLive, inlineQuestion, rememberRoute } from './mission-live.ts';
import type { IncomingMessage } from './bot/channel.ts';
import type { ReplayableEventBus } from './events.ts';
import type { BotSettings, ChatEngine, ChatEvent, ChatStore, Conversation, Turn } from './types.ts';

export type MissionAction = 'approve' | 'deny' | 'steer' | 'skip' | 'pause' | 'resume' | 'cancel';
type OperatorAction = MissionAction | 'answer';
export type MissionCard = { action: OperatorAction; conversationId: string; turnId: string; resourceId: string; expectedVersion: string };
export type MissionCommand = MissionCard & { idempotencyKey: string; text?: string };
export type MissionAccess = (conversation: Conversation, action?: OperatorAction) => boolean;
/** Only a request admitted by the local desktop capability receives this principal. */
export const missionOperator: MissionAccess = () => true;
type ReceiptStatus = 'applied' | 'duplicate' | 'conflict' | 'stale' | 'unconfirmed' | 'unavailable' | 'forbidden' | 'invalid';
export type MissionReceipt = { status: ReceiptStatus; receiptId?: string };
type MissionEngine = Pick<ChatEngine, 'getConversation' | 'resolveApproval' | 'skipTool' | 'abort' | 'pauseTurn' | 'resumeTurn' | 'steerQueue' | 'usageBudget'> & {
  extensionContext?(id: string, turnId: string): Pick<ReturnType<NonNullable<ChatEngine['extensionContext']>>, 'currentBlocks' | 'activeModelId'>;
  steerTurn?(id: string, expectedTurnId: string, input: { text: string; requestId: string }): Promise<boolean>;
  send?: ChatEngine['send'];
};
export type MissionOptions = { latestPlugin?:(id:string)=>import('./types.ts').KernelPayloads['plugin_job']|undefined; store: ChatStore; engine: MissionEngine; bus: ReplayableEventBus;
  projectIdFor(conversation: Conversation): string | null; botSettings?: () => BotSettings };
export type MissionControl = ReturnType<typeof createMissionControl>;
type ImMessage = Pick<IncomingMessage, 'chatId' | 'senderId' | 'isGroup' | 'userIds'>;
type ImPaired = (pairKey: string, account: string) => boolean;
type ImBinding = { conversationId: string; account: string; project: string; origin: string; isGroup: boolean; userIds: string[] };
type ImCode = { action: MissionAction; code: string; detail?: string; toolName?: string };
const IM_CODE_TTL = 5 * 60 * 1000;
const IM_REQUEST_PREFIX = 'im ';
const actions: readonly OperatorAction[] = ['approve', 'deny', 'steer', 'skip', 'pause', 'resume', 'cancel', 'answer'];

/** Reject extra authority, action-specific payload mixups and missing concurrency tokens at both entries. */
function isCommand(value: unknown): value is MissionCommand {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const body = value as Record<string, unknown>;
  const keys = ['action', 'conversationId', 'turnId', 'resourceId', 'expectedVersion', 'idempotencyKey'];
  const withText = body.action === 'steer' || body.action === 'answer';
  if (withText) keys.push('text');
  return keys.length === Object.keys(body).length && keys.every(key => typeof body[key] === 'string')
    && actions.includes(body.action as OperatorAction) && /^[0-9a-f]{64}$/.test(String(body.expectedVersion))
    && ['conversationId', 'turnId', 'resourceId', 'idempotencyKey'].every(key => /^[^\s\x00-\x1f]{1,240}$/u.test(String(body[key])))
    && (!withText || (typeof body.text === 'string' && body.text.length <= 16000 && !!body.text.trim()));
}

/** Hash structured values without retaining steer text or raw host blocks in the receipt database. */
function digest(parts: unknown[]): string { return createHash('sha256').update(JSON.stringify(parts)).digest('hex'); }

/** Bot origins use the physical project path when settings point through a junction. */
function botProjectKey(project: string): string {
  try { return pathKey(realpathSync.native(project)); } catch { return pathKey(project); }
}

/** Opposite decisions and pause/resume share the lifecycle of the resource they would change. */
function slot(card: Omit<MissionCard, 'expectedVersion'>): string {
  const family = card.action === 'approve' || card.action === 'deny' ? 'approval'
    : ['pause', 'resume', 'cancel'].includes(card.action) ? 'lifecycle' : card.action;
  return digest([card.conversationId, card.turnId, family, card.resourceId]);
}

/** Reserve the version on disk before entering a host method with possible external effects. */
export function createMissionControl(options: MissionOptions) {
  const { store, engine } = options;
  const db = store.db;
  db.exec(`CREATE TABLE IF NOT EXISTS mission_action_receipts (
    receipt_id TEXT PRIMARY KEY, request_key TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL,
    resource TEXT NOT NULL, version TEXT NOT NULL, action TEXT NOT NULL, status TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS mission_receipts_by_resource ON mission_action_receipts(resource);
    CREATE UNIQUE INDEX IF NOT EXISTS mission_reserved_version ON mission_action_receipts(resource, version)
      WHERE status IN ('started','applied','unconfirmed');
    CREATE TABLE IF NOT EXISTS mission_im_codes (
      code_hash TEXT PRIMARY KEY, audience TEXT NOT NULL, conversation_id TEXT NOT NULL,
      turn_id TEXT NOT NULL, resource_id TEXT NOT NULL, version TEXT NOT NULL, action TEXT NOT NULL,
      expires INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS mission_im_expires ON mission_im_codes(expires);`);
  const lookup = db.prepare('SELECT receipt_id, fingerprint, status FROM mission_action_receipts WHERE request_key = ?');
  const reserved = db.prepare(`SELECT receipt_id, request_key, fingerprint, status FROM mission_action_receipts
    WHERE resource = ? AND version = ? AND status IN ('started','applied','unconfirmed')`);
  const revision = db.prepare(`SELECT rowid AS revision, action FROM mission_action_receipts WHERE resource = ? AND status = 'applied' ORDER BY rowid DESC LIMIT 1`);
  const lastReceipt = db.prepare(`SELECT rowid AS revision, receipt_id, action, status, version FROM mission_action_receipts
    WHERE resource = ? ORDER BY rowid DESC LIMIT 1`);
  /** Resolve only the active row's resource hashes. Never expose request keys or command bodies. */
  function receiptFor(turn: Turn, access: MissionAccess, owner: Conversation) {
    const resources: Array<[OperatorAction, string]> = [['pause', turn.id], ['steer', turn.id]];
    for (const block of turn.blocks) {
      if (block.kind === 'approval') resources.push(['approve', block.approvalId]);
      if (block.kind === 'question') resources.push(['answer',block.questionId]);
      if (block.kind === 'tool') resources.push(['skip', block.id]);
    }
    let newest = 0;
    let result = null;
    for (const [action, resourceId] of resources) {
      const row = lastReceipt.get(slot({ action, conversationId: owner.id, turnId: turn.id, resourceId }));
      if (!row || Number(row.revision) <= newest || !access(owner, row.action as OperatorAction)) continue;
      newest = Number(row.revision);
      result = { receiptId: String(row.receipt_id), resourceId, resourceVersion: String(row.version),
        action: String(row.action), status: row.status === 'started' ? 'unconfirmed' : String(row.status) };
    }
    return result;
  }
  const reserve = db.prepare(`INSERT OR IGNORE INTO mission_action_receipts VALUES (?, ?, ?, ?, ?, ?, 'started')`);
  const finish = db.prepare('UPDATE mission_action_receipts SET status = ? WHERE receipt_id = ?');
  const saveCode = db.prepare('INSERT OR IGNORE INTO mission_im_codes VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const loadCode = db.prepare('SELECT * FROM mission_im_codes WHERE code_hash = ?');
  const expireCodes = db.prepare('DELETE FROM mission_im_codes WHERE expires <= ?');
  const hasState = db.prepare('SELECT 1 FROM state WHERE key = ?');
  const producing = new Map<string, Promise<MissionReceipt>>();
  const skippable = new Map<string, { turnId: string; tools: Set<string> }>();
  /** The stream adds one display prefix, even if the provider ID already starts with tool:. */
  const callId = (blockId: string) => blockId.replace(/^tool:/, '');
  /** Only the engine knows which in-flight tools registered a cancellation handler. */
  function observe(event: ChatEvent) {
    if (event.visibility === 'private') return;
    rememberRoute(store,event);
    if (event.type === 'tool_slow') {
      const { turnId, toolCallId } = event.payload;
      let entry = skippable.get(event.conversationId);
      if (!entry || entry.turnId !== turnId) {
        entry = { turnId, tools: new Set() };
        skippable.set(event.conversationId, entry);
      }
      if (event.payload.skippable) entry.tools.add(toolCallId); else entry.tools.delete(toolCallId);
    } else if (event.type === 'tool_skipped' || (event.type === 'block' && event.block.kind === 'tool' && event.block.status !== 'running')) {
      const entry = skippable.get(event.conversationId);
      const turnId = event.type === 'block' ? event.turnId : event.payload.turnId;
      if (entry?.turnId === turnId) entry.tools.delete(event.type === 'block' ? callId(event.block.id) : event.payload.toolCallId);
    } else if (event.type === 'conversation_deleted') skippable.delete(event.conversationId);
    else if (event.type === 'turn' && event.turn.status !== 'running' && skippable.get(event.turn.conversationId)?.turnId === event.turn.id) {
      skippable.delete(event.turn.conversationId);
    }
  }
  for (const event of options.bus.since(0)) observe(event);
  const unsubscribe = options.bus.subscribe(observe);

  /** Issue only cards for a visible active turn, using host state and committed operator revisions. */
  function turnCards(access: MissionAccess, conversation: Conversation, turn: Turn): MissionCard[] {
    if (turn.hidden || turn.undone || turn.status !== 'running' || conversation.archived || !access(conversation)) return [];
    const cards: MissionCard[] = [];
    const add = (action: OperatorAction, resourceId: string, state: unknown) => {
      if (!access(conversation, action)) return;
      const card = { action, conversationId: conversation.id, turnId: turn.id, resourceId };
      const resource = slot(card);
      const previous = revision.get(resource);
      if (previous && (previous.action === 'cancel' || ['approve', 'deny', 'skip', 'answer'].includes(action))) return;
      const expectedVersion = digest([resource, state, previous?.revision ?? 0]);
      cards.push({ ...card, expectedVersion });
    };
    for (const block of turn.blocks) {
      if (block.kind === 'question' && engine.send && inlineQuestion(conversation,block)) add('answer',block.questionId,block);
      if (block.kind === 'approval' && block.decision === 'pending') {
        add('approve', block.approvalId, block);
        add('deny', block.approvalId, block);
      }
      const entry = skippable.get(conversation.id);
      if (block.kind === 'tool' && block.status === 'running' && engine.skipTool && entry?.turnId === turn.id && entry.tools.has(callId(block.id))) {
        add('skip', block.id, [block.name, block.startedAt]);
      }
    }
    const state = turn.operatorPause ?? 'running';
    if (state === 'running' && engine.pauseTurn) add('pause', turn.id, state);
    if (state !== 'running' && engine.resumeTurn) add('resume', turn.id, state);
    if (engine.steerTurn && turn.access !== 'read' && !turn.blocks.some(block => block.kind === 'question' && block.answer === undefined)) {
      add('steer', turn.id, state);
    }
    add('cancel', turn.id, state);
    return cards;
  }

  /** Recheck the host resource immediately before taking the durable reservation. */
  function controls(access: MissionAccess, id: string): MissionCard[] {
    const owner = store.getConversation(id);
    if (!owner || !access(owner)) return [];
    const { turns } = engine.getConversation(id);
    const active = turns.findLast(turn => !turn.hidden);
    return active ? turnCards(access, owner, active) : [];
  }

  /** A guarded steer can never spill into an answer, a follow-up or another turn. */
  async function dispatch(input: MissionCommand, receiptId: string): Promise<ReceiptStatus> {
    const { action, conversationId, turnId, resourceId } = input;
    switch (action) {
      case 'approve':
      case 'deny': engine.resolveApproval(resourceId, action === 'approve' ? 'allow' : 'deny'); break;
      case 'cancel': await engine.abort(conversationId); break;
      case 'skip': return await engine.skipTool?.(conversationId, callId(resourceId)) ? 'applied' : 'stale';
      case 'pause': return await engine.pauseTurn?.(conversationId, turnId) ? 'applied' : 'stale';
      case 'resume': return await engine.resumeTurn?.(conversationId, turnId) ? 'applied' : 'stale';
      case 'steer': return await engine.steerTurn?.(conversationId, turnId, { text: input.text!, requestId: receiptId }) ? 'applied' : 'stale';
      case 'answer': {
        // An addressed question is resolved before normal queuing. Never send unaddressed chat as a fallback.
        const result = await engine.send?.(conversationId, { questionId:resourceId, text:input.text! });
        return result?.turnId === turnId ? 'applied' : 'stale';
      }
    }
    return 'applied';
  }

  /** Return the original receipt on retry, including across restarts, without reissuing uncertain work. */
  async function applyCommand(access: MissionAccess, raw: unknown, shareVersion: boolean): Promise<MissionReceipt> {
    if (!isCommand(raw)) return { status: 'invalid' };
    const input = { ...raw };
    const owner = store.getConversation(input.conversationId);
    if (!owner || !access(owner) || !access(owner, input.action)) return { status: 'forbidden' };
    const resource = slot(input);
    const fingerprint = digest([resource, input.action, input.expectedVersion, input.text ?? null]);
    // A space distinguishes the IM namespace from all valid caller-supplied Web keys.
    const requestKey = shareVersion ? IM_REQUEST_PREFIX + input.idempotencyKey : input.idempotencyKey;
    const findPrevious = () => {
      const keyed = lookup.get(requestKey);
      if (keyed) return keyed;
      const occupant = reserved.get(resource, input.expectedVersion);
      if (occupant && (shareVersion || String(occupant.request_key).startsWith(IM_REQUEST_PREFIX))) return occupant;
    };
    const replay = async (previous: NonNullable<ReturnType<typeof findPrevious>>): Promise<MissionReceipt> => {
      if (previous.fingerprint !== fingerprint) return { status: 'conflict' };
      const receiptId = String(previous.receipt_id);
      const job = producing.get(receiptId);
      const status = job ? (await job).status : previous.status;
      return { status: status === 'applied' ? 'duplicate' : status === 'stale' ? 'stale' : 'unconfirmed', receiptId };
    };
    const previous = findPrevious();
    if (previous) return replay(previous);
    if (!controls(access, owner.id).some(card => card.action === input.action && card.turnId === input.turnId
      && card.resourceId === input.resourceId && card.expectedVersion === input.expectedVersion)) return { status: 'stale' };
    if (input.action === 'answer') {
      const question = store.getTurn(input.turnId)?.blocks.find(b => b.kind === 'question' && b.questionId === input.resourceId);
      if (shareVersion || question?.kind !== 'question' || !inlineQuestion(owner,question)) return { status:'stale' };
      if (question.choices?.length && !question.choices.includes(input.text!)) return { status:'invalid' };
    }
    const receiptId = randomUUID();
    if (!reserve.run(receiptId, requestKey, fingerprint, resource, input.expectedVersion, input.action).changes) {
      const winner = findPrevious();
      return winner ? replay(winner) : { status: 'conflict' };
    }
    const job = dispatch(input, receiptId).catch(() => 'unconfirmed' as const).then(status => {
      finish.run(status, receiptId);
      const change = { type: 'automation_changed' as const, visibility: 'session' as const, conversationId: owner.id, turnId: input.turnId };
      options.bus.emit(change);
      return { status, receiptId };
    });
    producing.set(receiptId, job);
    try { return await job; } finally { producing.delete(receiptId); }
  }

  /** Preserve the Web entry's explicit idempotency-key contract. */
  function act(access: MissionAccess, raw: unknown): Promise<MissionReceipt> {
    return applyCommand(access, raw, false);
  }

  /** Resolve current credentials and the adapter's canonical sender independently of alias allowlisting. */
  function imIdentity(kind: string, message: ImMessage) {
    const bot = options.botSettings?.();
    const channel = bot?.channels.find(item => item.kind === kind && item.enabled);
    if (!bot?.enabled || !bot.project || !channel || !message.senderId || !message.chatId) return null;
    const allow = channel.allowUsers.map(alias => alias.trim()).filter(Boolean);
    const aliases = message.userIds.filter(alias => allow.includes(alias));
    if (!aliases.length) return null;
    const account = channel.kind === 'telegram' ? channel.token.split(':')[0]! : channel.appId;
    const credential = channel.kind === 'telegram' ? channel.token : channel.appSecret;
    if (!account || !credential) return null;
    const project = botProjectKey(bot.project);
    const audience = message.isGroup ? 'group' : 'private';
    const origin = `bot:${kind}:v2:${audience}:${digest([kind, account, project, audience, message.chatId, message.senderId])}`;
    return { origin, account, aliases, project, pairKey: digest([origin, credential]), edit: bot.access === 'edit' };
  }

  /** Use the per-origin record first, including an explicit null written by /new. */
  function imContext(kind: string, message: ImMessage, paired: ImPaired) {
    const identity = imIdentity(kind, message);
    if (!identity?.edit || message.isGroup || !paired(identity.pairKey, identity.account)) return null;
    const key = `bot.conversation.${identity.origin}`;
    const binding = hasState.get(key)
      ? store.getState<ImBinding>(key)
      : store.getState<Record<string, ImBinding>>('bot.chats')?.[`${kind}:${message.chatId}`];
    if (!binding?.conversationId || binding.origin !== identity.origin || binding.account !== identity.account
      || binding.isGroup !== false || !binding.project || botProjectKey(binding.project) !== identity.project
      || !Array.isArray(binding.userIds) || !binding.userIds.some(alias => identity.aliases.includes(alias))) return null;
    const owner = store.getConversation(binding.conversationId);
    if (!owner || owner.archived || owner.origin !== identity.origin || botProjectKey(owner.project) !== identity.project) return null;
    const turn = engine.getConversation(owner.id).turns.findLast(item => !item.hidden);
    if (!turn || turn.undone || turn.access === 'read') return null;
    return { owner, turn, audience: identity.pairKey };
  }

  /** Issue only canonical host cards. An approval's two choices use one code and one version. */
  function imCodes(kind: string, message: ImMessage, paired: ImPaired, now: number,
    target?: { conversationId: string; turnId: string; approvalId: string }): ImCode[] | null {
    const context = imContext(kind, message, paired);
    if (!context || context.turn.status !== 'running') return null;
    const { owner, turn, audience } = context;
    if (target && (owner.id !== target.conversationId || turn.id !== target.turnId)) return null;
    expireCodes.run(now);
    const entries: ImCode[] = [];
    for (const card of turnCards(missionOperator, owner, turn)) {
      if (card.action === 'answer') continue; // Local questions have no IM codes.
      if (card.action === 'deny' || (target && (card.action !== 'approve' || card.resourceId !== target.approvalId))) continue;
      const code = randomBytes(8).toString('hex');
      if (!saveCode.run(digest([code]), audience, owner.id, turn.id, card.resourceId,
        card.expectedVersion, card.action, now + IM_CODE_TTL).changes) continue;
      const approval = card.action === 'approve' ? turn.blocks.find(block => block.kind === 'approval' && block.approvalId === card.resourceId) : undefined;
      entries.push({ action: card.action, code, ...(approval?.kind === 'approval' && {
        detail: approval.summary, toolName: approval.toolName,
      }) });
    }
    return entries;
  }

  /** Validate the recipient before returning any state or using the Web receipt reservation. */
  async function imAct(kind: string, message: ImMessage, paired: ImPaired, now: number, code: string,
    action: MissionAction, text?: string): Promise<MissionReceipt> {
    const context = imContext(kind, message, paired);
    if (!context) return { status: 'forbidden' };
    const codeHash = digest([code]);
    const row = loadCode.get(codeHash);
    if (!row) return { status: 'stale' };
    if (row.audience !== context.audience || row.conversation_id !== context.owner.id) return { status: 'forbidden' };
    if (Number(row.expires) <= now || row.turn_id !== context.turn.id) return { status: 'stale' };
    if (row.action !== action && !(row.action === 'approve' && action === 'deny')) return { status: 'conflict' };
    return applyCommand(owner => owner.id === context.owner.id, {
      action, conversationId: row.conversation_id, turnId: row.turn_id, resourceId: row.resource_id,
      expectedVersion: row.version, idempotencyKey: codeHash, ...(action === 'steer' && { text }),
    }, true);
  }
  /** Revalidate the resource against the scope selected on the submitting surface. */
  function scopedAccess(access: MissionAccess, scope: MissionScope): MissionAccess {
    return (owner, action) => {
      if (!access(owner, action)) return false;
      if (scope.scope === 'session') return owner.id === scope.conversationId;
      if (scope.scope === 'all') return true;
      const anchor = scope.conversationId ? store.getConversation(scope.conversationId) : null;
      const project = anchor && access(anchor) ? options.projectIdFor(anchor) : scope.projectId;
      return !!project && options.projectIdFor(owner) === project;
    };
  }
  return { controls, act, scopedAccess, imIdentity, imCodes, imAct,
    subscribeLive: createMissionLive(options, turnCards, scopedAccess, receiptFor),
    project: createMissionProjection(options, turnCards), close: unsubscribe };
}
