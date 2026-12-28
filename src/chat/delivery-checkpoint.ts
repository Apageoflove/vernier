/** Host-only file baselines and receipt-bound delivery checks for a single main turn. */
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { extractPaths, planDeliverables, writeDomainOf } from './expert-deliverables.ts';
import { decide } from './permissions.ts';
import { probeDirectoryUnder, readPlainFile } from './safe-paths.ts';
import type { ChatStore, PermissionMode, Turn } from './types.ts';
import { historyIsLegal, type TranscriptMessage } from './steer-preempt.ts';
import { parseSteerQueue, steerQueueKey } from './steer-queue.ts';
import { manuscriptParts, requestsCoverage } from './paragraph-coverage.ts';
import type { Requirement } from './requirements-ledger.ts';

/** A numbered task list is part of the spec. Only strip inline source material from manuscript requests. */
export function deliverySpec(text: string): string {
  const { instruction, inline } = manuscriptParts(text);
  return inline && (requestsCoverage(instruction) || /摘要|总结|概括|校对|润色|改写稿件/.test(instruction)) ? instruction : text;
}

/** A true return is a host reservation for exactly this next follow-up, never a permission grant. */
export type ContinuationReservation = {
  conversationId: string; turnId: string; modelId: string; attempt: number; access: 'edit';
  revision: number; inputDigest: string; maxOutputTokens: number; spentTokens: number;
  remainingTokens: number | null; reason: 'length' | 'missing';
};

/** Reject duplicated calls, early results, images and unknown effects even if the transcript is balanced in aggregate. */
export function safeDeliveryHistory(messages: readonly TranscriptMessage[]): boolean {
  if (!historyIsLegal(messages)) return false;
  const seen = new Set<string>();
  const open = new Map<string, string>();
  for (const message of messages) {
    if (message.role === 'toolResult') {
      const id = message.toolCallId;
      if (!id || message.isError || !open.has(id) || (message.toolName && open.get(id) !== message.toolName)) return false;
      open.delete(id);
    } else if (open.size) return false;
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part?.type === 'image') return false;
      if (part?.type !== 'toolCall') continue;
      if (message.role !== 'assistant' || !part.id || !part.name || seen.has(part.id)) return false;
      seen.add(part.id);
      open.set(part.id, part.name);
    }
  }
  return !open.size;
}

type Output = { pathDigest: string; before: string | null; after: string | null; receipt?: string };
type Point = {
  revision: number; inputDigest: string; attempts: number; files: Output[];
  legacyFollowUp?: boolean;
  checks: { commandDigest: string; receipt?: string; snapshot?: string }[];
  pending: number[]; blocked: boolean;
};
type Context = {
  project: string; runtime: string; store: ChatStore; turn: Turn; resume: boolean;
  requirements(): Requirement[];
  permission(): PermissionMode; protectedRoots(): readonly string[];
};

/** The checkpoint stores bounded digests only, not raw prompts, filenames, tool output or commands. */
function digest(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Denied, linked or unreadable paths are distinct from genuinely absent files. */
function snapshot(ctx: Context, path: string): string | null | undefined {
  const absolute = resolve(ctx.project, path);
  try {
    if (probeDirectoryUnder(ctx.project, dirname(absolute)).kind === 'refused') return;
    if (!allowed(ctx, path, 'read')) return;
    const stat = lstatSync(absolute);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1 || stat.size > 8 * 1024 * 1024) return;
    const file = readPlainFile(absolute);
    return file && file.buffer.length === stat.size ? digest(file.buffer) : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
  }
}

/** Reuse the engine's policy. An approval request does not count as standing permission. */
function allowed(ctx: Context, path: string, tool: string) {
  return decide({ project: ctx.project, runtime: ctx.runtime, protectedRoots: ctx.protectedRoots(),
    mode: ctx.permission(), access: ctx.turn.access, tool, args: { path } }).decision === 'allow';
}

/** Only an entire instruction affirming the existing constraints can preserve the original work. */
function preservesScope(text: string): boolean {
  return /^(?:请)?(?:继续)?(?:保持(?:原有?|现有)?(?:文件内容|内容|约束|要求|任务范围)不变|沿用原有?(?:约束|要求|任务范围|文件内容|内容))[。！!]?$/u.test(text.trim());
}

/** Record explicit file obligations only. Discussion, examples, and quoted manuscripts are not assignments. */
export function trackDelivery(ctx: Context, text: string) {
  const { turn, store, project } = ctx;
  // A whole object or array is reference data. Never treat a JSON prefix as covering a trailing task.
  if (/^\s*[\[{]/u.test(text)) {
    try { JSON.parse(text); return; }
    catch { /* Mixed or malformed input still goes through the normal obligation checks. */ }
  }
  const key = 'delivery:' + turn.conversationId + ':' + turn.id;
  const previous = ctx.resume ? store.getState<Point>(key) : null;
  // A truncated record cannot become a new baseline on restart. Treat its shape as untrusted.
  const saved = (previous?.revision === 1 || (previous?.revision === 2 && turn.messages?.length === 2
    && Array.isArray(previous.files) && previous.files.some(file => file?.receipt)))
    && Number.isInteger(previous.attempts) && previous.attempts >= 0 && previous.attempts <= 2
    && Array.isArray(previous.files) && Array.isArray(previous.checks) && Array.isArray(previous.pending) ? previous : null;
  const explicitStep = /(?:[，,。；;\n]|然后|再)\s*(?:然后|再|请|并)?\s*(?:创建|新建|修改|更新|写入|create\b|edit\b)/iu.test(text);
  if (turn.planReview?.kind === 'draft' || (!explicitStep && /^(?:请问|如何|怎么|为什么|解释|说明一下|只读(?:分析|查看|说明)|只(?:需|要)?(?:解释|说明|分析|给出?方案)|(?:please\s+)?(?:explain|describe|how|why|what)\b)|[?？]\s*$/iu.test(text.trim()))) return;
  const names = extractPaths(text);
  const paths = writeDomainOf(names, project);
  if (!paths.length) return;
  // Status updates and evidence are not revisions. Steer, cancellation and changed task text invalidate old proofs.
  const requirements = () => ctx.requirements().filter(row => row.turnId === turn.id);
  const revisionKey = (messages = turn.messages, rows = requirements()) =>
    digest(JSON.stringify([ctx.project, turn.id, text, messages, turn.attachments,
      rows.map(row => [row.id, row.revision, row.status === 'dropped-by-user'])]));
  const inputDigest = revisionKey();
  // Use the shared parser only for obligations. Textual hints are neither an inventory nor a write grant.
  const plan = planDeliverables({ project, text, profiles: [] });
  // Mixed Q&A may request a save without specifying whether the file exists.
  // Observe these writes only. Never turn a discovery hint into a retry grant.
  const savePaths = (body:string) => {
    if (!/保存(?:到|至|为)|写入|导出(?:到|为)|\bsave\b/iu.test(body) ||
        /(?:禁止|无需|不要|不得|执行|部署|运行|提交|删除|上传|发送|并测试)/u.test(body)) return [];
    const raw=extractPaths(body);
    const safe=writeDomainOf(raw,project);
    return safe.length===raw.length ? safe : [];
  };
  const rows = requirements();
  const saves = new Set(rows.filter(r => r.action && r.sourceMessageId === turn.id)
    .flatMap(r => savePaths(r.text)));
  // An unnumbered file request carries no action flag. Match the entire
  // instruction and the host's single planned path. Keep this proof separate
  // from "saves" so it cannot suppress or grant a follow-up or a budget check.
  function standaloneWrite() {
    const row = rows[0];
    if (rows.length !== 1 || !row || row.action || row.kind || row.question ||
        turn.attachments.length || row.sourceMessageId !== turn.id || row.quote !== row.text ||
        row.text !== text.trim() || row.text !== turn.userText.trim() ||
        names.length !== 1 || paths.length !== 1 || plan.deliverables.length !== 1 ||
        plan.deliverables[0]!.path !== paths[0] || plan.checks.length) return;
    const request = row.text.replace(/^(?:请\s*|please\s+)/iu, '');
    const verb = /^(新建|创建|写入|write\b|create\b)\s*/iu.exec(request);
    if (!verb) return;
    if (/^(新建|创建|create)$/iu.test(verb[1]!) && plan.deliverables[0]!.operation !== 'create') return;
    const target = request.slice(verb[0].length)
      .replace(/^(?:(?:a|one)\s+)?(?:sample\s+|example\s+)?file\s+/iu, '')
      .replace(/^to\s+/iu, '').replace(/[.。]$/u, '');
    const path = names[0]!;
    if ([path, '"'+path+'"', "'"+path+"'", '`'+path+'`','“'+path+'”'].includes(target)) return row.id;
  }
  const standalone = standaloneWrite();
  const items:Array<{path:string;operation:'edit'|'create'}>=[...plan.deliverables];
  for(const path of saves) if(!items.some(item=>item.path===path)) items.push({path,operation:'edit'});
  if (!items.length) return;
  const invalid = items.length > 32 || plan.checks.length > 12 || items.some(i => i.path.length > 300);
  const targets = items.slice(0, 32);
  const commands = plan.checks.slice(0, 12);
  const current = () => targets.map(item => snapshot(ctx, item.path));
  const initial = current();
  const state: Point = saved ?? {
    revision: 1, inputDigest, attempts: 0,
    files: targets.map(({ path }, i) => ({ pathDigest: digest(path), before: initial[i] ?? null, after: null })),
    checks: commands.map(command => ({ commandDigest: digest(command) })), pending: [], blocked: false,
  };
  const mismatch = ctx.resume && (!saved || saved.inputDigest !== inputDigest || saved.files.length !== targets.length ||
    saved.checks.length !== commands.length || targets.some((v, i) => saved.files[i]?.pathDigest !== digest(v.path)) ||
    commands.some((v, i) => saved.checks[i]?.commandDigest !== digest(v)));
  const drift = !mismatch && saved && saved.files.some((file, i) => initial[i] !== (file.receipt ? file.after : file.before));
  let fault = invalid || mismatch || initial.includes(undefined) || !!drift;
  // A bare write has no existence precondition. Only accept an observed result, never infer a creation grant.
  const receiptOnly = saves.size>0 || targets.length === 1 && targets[0]?.operation === 'edit' && state.files[0]?.before === null
    && names.length === 1 && /^(?:请\s*|please\s+)?(?:写入\s*|write\s+(?:to\s+)?)[`"'“‘]?(\S+?)[`"'”’]?[.。]?$/iu.exec(text.trim())?.[1] === names[0];
  const persist = () => { if (!mismatch) store.setState(key, state); };
  const pendingChecks = new Map<string, string>();
  const fingerprint = (values: ReturnType<typeof current>) => digest(JSON.stringify([state.inputDigest, values]));
  let firstWrite: string | undefined;

  /** Rebind only before the first receipt, with the initial task and every original requirement intact. */
  function bindFirstWrite(id: string, verified=false) {
    const messages = turn.messages;
    if (id !== firstWrite || ctx.resume || messages?.length !== 2 || turn.status !== 'running'
        || turn.access !== 'edit' || turn.outcome || turn.operatorPause || turn.undone || turn.withdrawnAt
        || turn.checkpointRetired || turn.attachments.length || turn.userText !== text
        || state.attempts || state.legacyFollowUp || (!verified && state.blocked) || pendingChecks.size
        || (!verified && state.files.some(file => file.receipt || file.after !== null))
        || state.checks.some(check => check.receipt || check.snapshot)) return;
    const [original, steer] = messages;
    if (original?.kind !== 'initial' || original.id !== turn.id || original.attachments.length
        || steer?.kind !== 'steer' || steer.id === original.id || steer.attachments.length || (!verified && !preservesScope(steer.text))) return;
    // A new, fully verified text deliverable may coexist with the original atomic write.
    // Never transfer a receipt to a replacement, command, cancellation, or another file.
    if(verified && (targets.length!==1 || commands.length || !/^(?:紧急|优先处理|插队|立刻先|马上先)/u.test(steer.text)
      || /取消|撤销|作废|改为|改成|换成|替换|不要|不得|禁止|停止|只读|写入|删除|执行|运行|新建/u.test(steer.text)
      || extractPaths(steer.text).length || state.files[0]?.receipt!==digest(id)
      || state.files[0]?.after!==current()[0] || !allowed(ctx,targets[0]!.path,'write')))return;
    if (turn.blocks.some(b => (b.kind === 'tool' && b.id !== 'tool:' + id
          && (b.status !== 'done' || !['read', 'find', 'grep', 'ls'].includes(b.name)))
        || (b.kind === 'approval' && b.decision !== 'allow' && b.decision !== 'allow_always')
        || b.kind === 'question' || b.kind === 'subagent' || b.kind === 'error')) return;
    const queue = parseSteerQueue(store.getState(steerQueueKey(turn.conversationId)));
    if (!queue.some(entry => entry.id === steer.id && entry.turnId === turn.id && entry.conversationId === turn.conversationId
        && entry.mode === 'steer' && entry.text === steer.text && !entry.attachments.length && !entry.withdrawnAt
        && (entry.status === 'delivered' || entry.status === 'acknowledged'))) return;
    const rows = requirements();
    const added = rows.filter(row => row.sourceMessageId === steer.id);
    if (added.length !== 1 || added.some(row => row.kind || row.revision !== 1 || row.status === 'dropped-by-user'
        || row.text !== steer.text.trim() || row.quote !== row.text)
        || revisionKey([original], rows.filter(row => row.sourceMessageId !== steer.id)) !== inputDigest) return;
    state.inputDigest = revisionKey(messages, rows);
    state.revision = 2;
  }

  /** Bind command success to the actual file bytes at both boundaries of the tool call. */
  function observe(id: string, start: boolean) {
    if (fault) return;
    const block = turn.blocks.find(b => b.id === 'tool:' + id);
    if (block?.kind !== 'tool' || block.parentToolCallId) return;
    const args = block.args as { path?: string; command?: string };
    if (start && block.name === 'write' && block.status === 'running' && !turn.blocks.some(b => b.kind === 'change')) {
      firstWrite ??= id;
    }
    const check = ['powershell', 'bash'].includes(block.name) && typeof args?.command === 'string'
      ? commands.indexOf(args.command.trim()) : -1;
    if (check >= 0 && start) {
      state.checks[check] = { commandDigest: digest(commands[check]!) };
      pendingChecks.set(id, fingerprint(current()));
      persist();
    }
    if (start || block.status !== 'done') return;
    if (check >= 0) {
      const snapshot = fingerprint(current());
      if (pendingChecks.get(id) === snapshot) Object.assign(state.checks[check]!, { receipt: digest(id), snapshot });
      pendingChecks.delete(id);
      persist();
    }
    if (!['write', 'edit'].includes(block.name) || typeof args?.path !== 'string') return;
    const index = targets.findIndex(d => resolve(project, d.path) === resolve(project, args.path!));
    if (index < 0) return;
    const after = snapshot(ctx, targets[index]!.path);
    if (!after) return;
    if (block.name === 'write') bindFirstWrite(id);
    Object.assign(state.files[index]!, { after, receipt: digest(id) });
    for (const check of state.checks) { delete check.receipt; delete check.snapshot; }
    persist();
  }

  /** Never accept external edits, a missing file, a stale check or a model's own success claim. */
  function verify() {
    const missing: string[] = [];
    const values = current();
    const revised = revisionKey() !== state.inputDigest;
    let blocked = fault || turn.access !== 'edit' || turn.outcome === 'unconfirmed' || revised;
    if (revised) missing.push('需求已修订或撤销，原交付回执不可沿用');
    state.pending = [];
    if (blocked) missing.push(drift ? '恢复时文件已变化，检查点冲突' : '权限不足、检查点不匹配或副作用未确认');
    if (!fault) for (const [i, item] of targets.entries()) {
      const file = state.files[i]!;
      const value = values[i];
      const wroteNew = (receiptOnly || !!standalone) && file.receipt && turn.blocks.some(block => block.kind === 'tool'
        && block.name === 'write' && block.status === 'done' && !block.parentToolCallId
        && block.id.startsWith('tool:') && digest(block.id.slice(5)) === file.receipt);
      const reason = value === undefined ? '路径或权限不可用'
        : item.operation === 'create' && file.before !== null ? '新建目标已存在'
        : item.operation === 'edit' && file.before === null && !wroteNew ? '待修改文件不存在'
        : value === null ? '未创建' : value === file.before ? '未修改'
        : !file.receipt || file.after !== value ? '未确认本轮写入或文件已变化' : '';
      if (!reason) continue;
      if (value === undefined || value !== file.before || (item.operation === 'create') !== (file.before === null)
          || !allowed(ctx, item.path, value === null ? 'write' : 'edit')) blocked = true;
      state.pending.push(i);
      missing.push(item.path + ' ' + reason);
    }
    const stamp = fingerprint(values);
    if (!fault && state.checks.some(check => !check.receipt || check.snapshot !== stamp)) missing.push('指定检查未验证或已过期');
    if (blocked && !missing.some(m => m.includes('权限'))) missing.push('权限或文件冲突，已挂起');
    // A successful receipt can clear missing items without opening the automatic follow-up boundary.
    state.blocked = blocked || receiptOnly;
    persist();
    return { blocked: state.blocked, missing, stamp, singleReceipt: !missing.length ? standalone : undefined };
  }

  /** During an automatic supplement permit only reads, pending outputs and outstanding exact checks. */
  function allowSupplement(name: string, raw: unknown) {
    if (fault || receiptOnly || turn.messages?.length !== 1 || turn.outcome || turn.access !== 'edit') return false;
    if (['read', 'find', 'grep', 'ls'].includes(name)) return true;
    const args = raw as { path?: string; command?: string };
    if (name === 'powershell' || name === 'bash') {
      const index = commands.indexOf(args?.command?.trim() ?? '');
      return index >= 0 && !state.checks[index]?.receipt && !verify().blocked && !state.pending.length;
    }
    if (!['edit', 'write'].includes(name) || typeof args?.path !== 'string') return false;
    const index = targets.findIndex(item => resolve(project, item.path) === resolve(project, args.path!));
    const file = state.files[index];
    return !!file && !file.receipt && state.pending.includes(index) && allowed(ctx, targets[index]!.path, name)
      && snapshot(ctx, targets[index]!.path) === file.before;
  }

  if (!mismatch && !saved) { state.pending = targets.map((_, i) => i); persist(); }
  function recheckVerifiedWrite(){
    if(!fault&&firstWrite&&state.revision===1&&turn.messages?.length===2)bindFirstWrite(firstWrite,true);
  }
  function saveReceipt(row:Requirement,stamp:string){
    if(row.sourceMessageId!==turn.id || row.revision!==1 || row.specEvidence)return;
    if(!row.action && row.id!==standalone)return;
    const paths=row.id===standalone ? [targets[0]!.path] : savePaths(row.text);
    if(!paths.length || (row.id!==standalone && paths.some(p=>!saves.has(p))))return;
    return digest(JSON.stringify([row.id,row.revision,paths,stamp]));
  }
  return { state, verify, saveReceipt, observe, persist, recheckVerifiedWrite, allowSupplement, invalidate() { fault = true; } };
}

export type DeliveryTracker = NonNullable<ReturnType<typeof trackDelivery>>;
