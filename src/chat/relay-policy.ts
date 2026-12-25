/** Host-owned fallback preference. A candidate is never a budget reservation or a transfer permit. */
import { directId, directService } from './direct-route.ts';
import type { ModelCatalog, Turn } from './types.ts';

export type RelayTarget = {
  id: string; served?: string; revision?:string; direct?:boolean; trusted: boolean; api: string;
  context?: number; output?: number; tools?: boolean; image?: boolean;
  price: { prompt: number; completion: number } | null;
};
type Task = {
  current: string; context: number; output: number; tools: boolean; image: boolean; critical: boolean; api: string;
};
type Decision = { action: 'offer' | 'confirm'; id: string } | { action: 'hold'; id?: never; reason: string };
const identifier = /^[a-z0-9][\w.-]{0,79}\/[a-z0-9][\w.:-]{0,118}$/iu;

export function serviceIdentifier(value:unknown):value is string {
  return typeof value==='string'&&identifier.test(value);
}

/** Accept exact IDs from the personal launcher, rejecting implicit permits and partial configurations. */
export function relayOrder(text?: string): readonly string[] {
  if (text === undefined) return [];
  const value = text.length <= 4096 ? JSON.parse(text) : null;
  if (value?.version !== 1 || Object.keys(value).length !== 2 || !Array.isArray(value.order)
    || value.order.length < 2 || value.order.length > 12 || new Set(value.order).size !== value.order.length
    || value.order.some((id: unknown) => typeof id !== 'string' || (!identifier.test(id)&&!directId(id)))) {
    throw new Error('备用模型顺序无效，请核对本机路由文件');
  }
  return Object.freeze(value.order);
}

/** Never assume a cached or guessed capability is an attested fact. */
function positive(n: number | undefined): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
}

/** Pick the first compatible successor. No wrap-around, automatic billing or hidden data transfer. */
export function relayDecision(order: readonly string[], task: Task, resolve: (id: string) => RelayTarget | undefined): Decision {
  const at = order.indexOf(task.current);
  if (at < 0 || at === order.length - 1) return { action: 'hold', reason: '当前模型没有指定后继' };
  if (!positive(task.context) || !positive(task.output)) return { action: 'hold', reason: '未确认接力所需的上下文和输出容量' };
  const missing = new Set<string>();
  for (const id of order.slice(at + 1)) {
    const target = resolve(id);
    if (!target || target.id !== id) { missing.add('实时目录'); continue; }
    const gaps: string[] = [];
    const service=directId(id)?target.direct===true&&directService(target.served):serviceIdentifier(target.served);
    if (!service) gaps.push('服务身份');
    if (target.trusted !== true) gaps.push('数据范围');
    if (!target.price || ![target.price.prompt,target.price.completion].every(n => Number.isFinite(n) && n >= 0)) gaps.push('费用');
    if (task.api !== target.api || !task.api) gaps.push('协议');
    if (!positive(target.context) || target.context < task.context + task.output
        || !positive(target.output) || target.output < task.output) gaps.push('容量');
    if (task.tools && target.tools !== true) gaps.push('工具');
    if (task.image && target.image !== true) gaps.push('图像');
    if (!gaps.length) return { action: task.image || task.critical ? 'confirm' : 'offer', id };
    for (const gap of gaps) missing.add(gap);
  }
  return { action:'hold', reason:'备用模型未满足接力条件（' + [...missing].join('、') + '）' };
}

/** Pin the last actual model before mutating a paused turn. A client-supplied model ID is not reauthorization. */
export function manualRelayModel(turn: Turn, requested: string | undefined, catalog: ModelCatalog): string | undefined {
  const order = catalog.relayOrder ?? [];
  const current = turn.modelId;
  const image = turn.attachments.some(a => a.kind === 'image')
    || turn.messages?.some(m => m.attachments.some(a => a.kind === 'image')) === true;
  const pinned = !!turn.planReview && image;
  if (pinned && (!current || (requested !== undefined && requested !== current))) {
    throw new Error('带图片的计划只能使用原模型继续');
  }
  // An explicit legacy choice remains supported. Omission must never invoke the catalog's default picker.
  if (!order.length && !pinned && requested !== undefined) return requested;
  if (!current) throw new Error('没有明确的本轮原模型，无法继续');
  const source = catalog.get(current);
  if (!source || source.id !== current || !source.toolCall || (image && !source.vision)) {
    throw new Error('本轮原模型不可用，不能自动替换');
  }
  if (!order.length) return current;
  if (turn.outcome === 'unconfirmed' || turn.blocks.some(b => b.kind === 'tool' && b.status === 'running')) {
    throw new Error('存在尚未确认的操作，请先核对工具回执');
  }
  const at = order.indexOf(current);
  if (at >= 0) {
    const live = catalog.relayTarget?.(current);
    if (live?.id !== current || live.trusted !== true || live.api !== source.api
        || live.tools !== true || (image && live.image !== true)) {
      throw new Error('实时目录未确认原模型可用性或数据范围，已挂起');
    }
  }
  if (requested === undefined || requested === current) return current;
  if (at < 0 || order.indexOf(requested) <= at) throw new Error('所选模型不在个人接力顺序的后继范围内');
  const task = {
    current, context: turn.usage?.contextTokens ?? 0, output: source.maxOutputTokens, api: source.api,
    tools: true, image, critical: turn.access !== 'read' || !!turn.planReview,
  };
  const resolve = (id: string) => catalog.relayTarget?.(id);
  // Check the exact selection first so a missing target cannot silently resolve to a later candidate.
  const selected = relayDecision([current, requested], task, resolve);
  if (selected.action === 'hold') throw new Error(selected.reason);
  const next = relayDecision(order, task, resolve);
  if (next.action === 'hold') throw new Error(next.reason);
  if (next.id !== requested) throw new Error('所选模型不是当前顺序中的首个可用后继');
  // The continue endpoint has no one-use host approval bound to this turn, recipient, data and cost.
  if (image) throw new Error('图片换模需重新确认接收方和附件范围，缺少有效授权，已挂起');
  if (next.action === 'confirm') throw new Error('高风险任务换模需本人重新确认，缺少有效授权，已挂起');
  throw new Error('未取得本轮目标模型的数据交接与预算授权，已挂起');
}
