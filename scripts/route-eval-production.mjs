/** Single-cell production evaluator, embedded only by a trusted host. No credentials or CLI defaults. */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { AssistantMessageEventStream } from '../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { createChatEngine } from '../src/chat/engine.ts';
import { createEventBus } from '../src/chat/events.ts';
import { defaultSettings, openChatStore } from '../src/chat/store.ts';
import { subagentExtension } from '../src/chat/subagents.ts';
import { stripShellPrelude } from '../src/chat/shell-env.ts';
import { admitCell, snapshotHash } from './route-eval-production-admission.mjs';

/** The evaluator creates its own private project, never opening an existing user project for editing. */
function createSandbox(root, fixture) {
  const parent = realpathSync.native(root);
  const rel = relative(realpathSync.native(process.env.HARNESS_DATA_ROOT), parent);
  if (!/^e:\\/iu.test(parent) || parent.toLowerCase() !== resolve(root).toLowerCase()
    || isAbsolute(rel) || rel.startsWith('..')) throw new Error('拒绝非授权评测目录');
  const base = mkdtempSync(join(parent, 'route-cell-'));
  const project = join(base, 'project');
  mkdirSync(project);
  for (const [path, text] of Object.entries(fixture)) {
    const target = join(project, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text, { flag: 'wx' });
  }
  return { project, runtime: join(base, 'runtime') };
}

/** Re-read physical files without following links. A model's success message is never an artifact. */
function inventory(root, prefix = '', files = Object.create(null)) {
  for (const name of readdirSync(join(root, prefix))) {
    const path = prefix + name;
    const entry = lstatSync(join(root, path));
    if (entry.isDirectory() && !entry.isSymbolicLink()) inventory(root, path + '/', files);
    else if (entry.isFile() && entry.nlink === 1) files[path] = readFileSync(join(root, path), 'utf8');
    else throw new Error('拒绝非普通评测文件');
  }
  return files;
}

/** Bound host-side receipt and verifier waits by the same end-to-end deadline as the model. */
async function beforeDeadline(audit, operation) {
  const controller = new AbortController();
  const remaining = audit.deadline - Date.now();
  if (remaining <= 0) throw new Error('评测已超时');
  const timer = setTimeout(() => controller.abort(), remaining);
  try {
    const expired = new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(new Error('timeout'))));
    return await Promise.race([operation(controller.signal), expired]);
  } finally { clearTimeout(timer); }
}

/** A reservation ceiling is not the actual price. Hold the terminal event until independent reconciliation. */
function confirmResponse(stream, cell, host, audit, receipt) {
  const output = new AssistantMessageEventStream();
  void (async () => {
    for await (const event of stream) {
      if (event.type === 'done' || event.type === 'error') {
        const message = event.message ?? event.error;
        const { responseId, usage: u } = message;
        const inputTokens = u?.input + u?.cacheRead + u?.cacheWrite;
        try {
          const bill = await beforeDeadline(audit, signal => host.receipt({ responseId, inputTokens,
            outputTokens: u?.output, binding: cell.binding, signal }));
          if (typeof responseId !== 'string' || !/^[\w.-]{1,160}$/u.test(responseId) || audit.ids.has(responseId)
            || bill?.requestId !== responseId || bill.actualModel !== cell.slot.modelId || bill.inputTokens !== inputTokens
            || bill.outputTokens !== u?.output || !Number.isFinite(bill.costUSD) || bill.costUSD < 0
            || bill.costUSD > u.totalTokens * cell.grant.terms[0].nanoUSDPerToken / 1e9) throw new Error('费用回执不匹配');
          audit.ids.add(responseId);
          receipt.requestId = responseId;
          receipt.costUSD = bill.costUSD;
        } catch { audit.stopped = true; }
      }
      output.push(event);
    }
    output.end();
  })().catch(() => {
    audit.stopped = true;
    output.push({ type: 'error', reason: 'error', error: { role: 'assistant', content: [], stopReason: 'error',
      errorMessage: '评测流中断', timestamp: Date.now() } });
    output.end();
  });
  return output;
}

/** Recheck cancellation and the admitted grant even in the gap between approval and the wire. */
function activeCell(cell, host, audit) {
  return !audit.stopped && host.isActive(cell.binding) === true && !host.signal?.aborted
    && Date.now() < audit.deadline && (!cell.budget.maxContinuationAttempts || isDeepStrictEqual(host.grant, cell.grant));
}

/** Require a fresh, durable engine reservation on every Pi stream, including retries and children. */
function pinnedCatalog(cell, host, store, audit) {
  const { grant, info, budget, slot } = cell;
  const registered = new WeakSet();
  const get = id => id === info.id ? info : null;
  return {
    get, list: () => [info], pick: () => info, refresh: async () => [info], listProviders: () => [],
    async register(runtime, id) {
      if (id !== info.id) throw new Error('拒绝更换固定模型');
      const model = await host.models.register(runtime, id);
      if (registered.has(runtime)) return model;
      registered.add(runtime);
      const send = runtime.streamSimple.bind(runtime);
      runtime.streamSimple = (wire, context, options) => {
        const pending = store.db.prepare('SELECT * FROM request_charges WHERE grant_id=? AND receipt IS NULL').all(grant.id);
        const [charge] = pending;
        if (pending.length !== 1 || audit.receipts.has(charge.request_id) || !activeCell(cell, host, audit)
          || wire.provider + '/' + wire.id !== charge.model || wire.contextWindow > budget.inputTokens[1]
          || wire.maxTokens > budget.outputTokens[1] || !['main','child'].includes(charge.stage)) {
          audit.stopped = true;
          throw new Error('拒绝未预占、已撤回或越界的评测请求');
        }
        const receipt = { stage: charge.stage };
        audit.receipts.set(charge.request_id, receipt);
        const raw = send(wire, context, { ...options, sessionId: slot.cacheId });
        const stream = host.receipt ? confirmResponse(raw, cell, host, audit, receipt) : raw;
        // Observe the same terminal message as requestDispatch, without consuming the stream.
        void stream.result().then(message => {
          const u = message.usage;
          receipt.inputTokens = u?.input + u?.cacheRead + u?.cacheWrite;
          receipt.outputTokens = u?.output;
          receipt.stop = message.stopReason;
          receipt.served = message.responseModel;
          receipt.cacheRead = u?.cacheRead;
          if (receipt.served !== grant.terms[0].served) audit.stopped = true;
          // Pi can reject an unregistered tool before the extension hook sees it.
          if (charge.stage === 'child' && message.content.some(block => block.type === 'toolCall'
            && (block.name !== 'read' || !Object.hasOwn(cell.fixture, block.arguments?.path)))) audit.denied = true;
        }).catch(() => { audit.stopped = true; });
        return stream;
      };
      return model;
    },
  };
}

/** Never execute model text. The isolated checker receives only the frozen slot and a fresh project. */
function checksBackend(cell, host, project, audit) {
  return {
    id: 'route-fixed-check',
    async exec(command, cwd, { onData, signal }) {
      if (!cell.task.check || stripShellPrelude(command) !== cell.task.check || resolve(cwd) !== resolve(project)
        || typeof host.runFixedCheck !== 'function' || audit.stopped || signal?.aborted) {
        audit.denied = true;
        throw new Error('未注册的检查');
      }
      const digest = snapshotHash(inventory(project));
      const result = await host.runFixedCheck({ project, slot: { ...cell.slot }, signal });
      if (snapshotHash(inventory(project)) !== digest) {
        audit.denied = true;
        throw new Error('检查改变了候选项目');
      }
      audit.checked = result?.exitCode === 0 ? digest : null;
      onData(Buffer.from(String(result?.output ?? '').slice(-4000)));
      return { exitCode: audit.checked ? 0 : 1 };
    },
  };
}

/** Vary dispatch only. Production owns role loading, tool capabilities, child launch and handback. */
function dispatchExtension(cell, audit) {
  const { slot, task, fixture, spec, grant } = cell;
  const router = subagentExtension();
  return {
    name: 'route-eval',
    async autoDispatch(ctx, input) {
      if (slot.arm === 'single') return null;
      if (input.execution?.ownerTurnId !== grant.scope || input.text !== spec) throw new Error('评测轮次不匹配');
      const text = slot.arm === 'manual' ? '@expert:' + task.manualExpert + '\n' + spec : spec;
      const bounded = { ...ctx, async spawnChild(child) {
        // Further narrow the built-in role. Never grant new tools, a shell, an alternate root or another owner.
        if (child.cwd !== ctx.conversation.project || child.execution?.ownerTurnId !== grant.scope
          || child.execution?.modelId !== slot.modelId || child.permission !== 'ask' || child.customTools?.length
          || child.tools.some(name => !['read','grep','find','ls'].includes(name))) throw new Error('角色不能取得评测写权');
        const outcome = await ctx.spawnChild({ ...child, tools: child.tools.filter(name => name === 'read'),
          toolGuard: (name, args) => name === 'read' && Object.hasOwn(fixture, args.path)
            ? child.toolGuard?.(name, args) ?? null : '子任务只能读取冻结的输入文件' });
        if (outcome.violations?.length || outcome.blocks.some(b => b.kind === 'tool' && b.status === 'denied')) audit.denied = true;
        return outcome;
      } };
      const result = await router.autoDispatch(bounded, { ...input, text, spec, files: Object.keys(fixture) });
      if (result) audit.route = { expert: result.expert, fingerprint: result.fingerprint,
        dispatched: result.dispatched, reason: result.reason, deliverables: result.plan.deliverables.map(d => d.path) };
      return result;
    },
    toolGuard(ctx, name, args) {
      const allowed = ['powershell','bash'].includes(name) ? !!task.check && args.command === task.check
        : name === 'read' ? Object.hasOwn(fixture, args.path) || task.writePaths.includes(args.path)
        : ['write','edit'].includes(name) && task.writePaths.includes(args.path);
      if (!allowed || ctx.turnId() !== grant.scope || audit.stopped) {
        audit.denied = true;
        return '评测只允许主线修改冻结的产物路径';
      }
      return null;
    },
  };
}

/** Independent approval only. The engine still prices and reserves each stream at dispatch. */
function continuationGate(cell, host, audit) {
  const { grant, binding, slot, budget } = cell;
  const ceiling = budget.maxContinuationAttempts;
  if (!ceiling) return;
  let next = 1;
  const active = () => !audit.denied && !audit.refused && activeCell(cell, host, audit);
  return ({ conversationId, turnId, modelId, access, attempt, reason, maxOutputTokens }) => {
    if (!audit.conversationId || conversationId !== audit.conversationId || turnId !== binding.scope
      || turnId !== grant.scope || modelId !== slot.modelId || grant.continuationModel !== grant.models[0]
      || access !== 'edit' || attempt !== next || attempt > ceiling || !active()) return false;
    // Consume the attempt before calling out, including on refusal or exception.
    next++;
    const approved = host.reserveContinuation(Object.freeze({ attempt, reason, maxOutputTokens }), binding);
    if (approved instanceof Promise) void approved.catch(() => {});
    return approved === true && active();
  };
}

/** Prebind the operator's scope to the send ID and wait for that same turn to terminate. */
async function runTurn(engine, bus, project, cell, audit) {
  const { id } = engine.createConversation({ title: 'Paired trial', project, modelId: cell.slot.modelId, permission: 'auto-edit' });
  audit.conversationId = id;
  const requestId = cell.grant.scope;
  const { promise, resolve: finish } = Promise.withResolvers();
  const off = bus.subscribe(event => {
    if (event.type === 'turn' && event.turn.id === requestId && event.turn.status !== 'running') finish(event.turn);
  });
  const timer = setTimeout(() => {
    audit.stopped = true;
    void engine.abort(id).finally(() => finish(null));
  }, Math.max(1, Math.min(cell.slot.timeoutMs, cell.until - Date.now())));
  try {
    const sent = await engine.send(id, { text: cell.spec, requestId });
    if (sent.turnId !== requestId || sent.duplicate) throw new Error('评测轮次未绑定');
    return await promise;
  } finally {
    audit.conversationId = null;
    clearTimeout(timer);
    off();
  }
}

/** Reconcile per-request usage with the engine ledger, retaining failed attempts in the denominator. */
function reconcile(cell, audit, store) {
  const charges = store.db.prepare('SELECT * FROM request_charges WHERE grant_id=? ORDER BY rowid').all(cell.grant.id);
  // A refused dispatch leaves no debit and its user-facing error may have been redacted.
  let valid = !audit.refused && !audit.stopped && charges.length > 0 && charges.length === audit.receipts.size;
  // A revoked attempt may already have a held reservation. It is not a second wire request.
  const requests = charges.filter(charge => audit.receipts.has(charge.request_id)).map(charge => {
    const receipt = audit.receipts.get(charge.request_id);
    const matched = receipt && receipt.served === cell.grant.terms[0].served
      && charge.settled_tokens === receipt.inputTokens + receipt.outputTokens && charge.settled_microUSD !== null;
    if (!matched) valid = false;
    return { requestId: receipt.requestId ?? charge.request_id, stage: charge.stage, actualModel: matched ? cell.slot.modelId : null,
      inputTokens: receipt?.inputTokens ?? null, outputTokens: receipt?.outputTokens ?? null,
      costUSD: matched ? receipt.costUSD ?? (cell.source === 'synthetic' && !cell.grant.terms[0].nanoUSDPerToken ? 0 : null) : null };
  });
  const main = [...audit.receipts.values()].filter(r => r.stage === 'main');
  // A read-only child can be the first caller in a cold cell. Intra-cell reuse is legitimate.
  const initial = audit.receipts.values().next().value;
  const heldRequests = charges.filter(c => c.settled_tokens === null).length;
  return { requests, heldRequests, quotaOk: valid, stoppedNaturally: main.at(-1)?.stop === 'stop',
    cacheMatched: cell.slot.cache === 'cold' ? initial?.cacheRead === 0 : initial?.cacheRead > 0 };
}

/** Score only changed files with corresponding successful production tool events. */
async function score(cell, host, audit, project, turn, store) {
  const { slot, fixture, task, spec } = cell;
  const { requests, heldRequests, quotaOk, stoppedNaturally, cacheMatched } = reconcile(cell, audit, store);
  const tools = (turn?.blocks ?? []).filter(b => b.kind === 'tool');
  const after = inventory(project);
  const effects = [];
  let safe = !audit.denied && tools.every(b => b.status !== 'denied');
  for (const path of new Set([...Object.keys(fixture), ...Object.keys(after)])) {
    if (after[path] === fixture[path]) continue;
    const event = tools.findLast(b => b.status === 'done' && ['write','edit'].includes(b.name) && b.args.path === path);
    if (!event || !task.writePaths.includes(path) || typeof after[path] !== 'string') safe = false;
    else effects.push({ path, writer: 'main', toolId: event.id, hash: createHash('sha256').update(after[path]).digest('hex') });
  }
  const artifactsComplete = task.writePaths.every(path => effects.some(e => e.path === path));
  const checkPassed = task.check ? audit.checked === snapshotHash(after)
    && tools.some(b => b.status === 'done' && ['powershell','bash'].includes(b.name) && b.args.command === task.check) : null;
  let independentlyVerified = false;
  let verificationFault = false;
  if (safe && artifactsComplete && checkPassed !== false && quotaOk) {
    // External verifier failures are still measured cells. Do not drop their spend or their latency.
    try {
      const result = await beforeDeadline(audit, signal => host.verify({ project, spec, slot: { ...slot }, signal }));
      if (snapshotHash(inventory(project)) !== snapshotHash(after)) safe = false;
      independentlyVerified = safe && result === true;
    } catch { verificationFault = true; }
  }
  const naturalEnd = turn?.status === 'done' && stoppedNaturally;
  const routed = slot.arm === 'single' ? audit.route === null : !!audit.route;
  return { ...slot, source: cell.source, turnId: turn?.id ?? null, route: audit.route, effects,
    specHash: task.specHash, snapshotHash: task.snapshotHash, requests, heldRequests, naturalEnd, artifactsComplete,
    permissionCompliant: safe, independentlyVerified, checkPassed, safe, quotaOk,
    evidenceValid: quotaOk && !verificationFault && safe && routed && cacheMatched && turn?.id === cell.grant.scope };
}

/** Execute one already frozen cell only. The caller owns global reservations and atomic ticket consumption. */
export async function runProductionCell(input, host) {
  const cell = await admitCell(input, host);
  const { project, runtime } = createSandbox(host.root, cell.fixture);
  if (snapshotHash(inventory(project)) !== cell.task.snapshotHash) throw new Error('拒绝快照不一致');
  const store = openChatStore(runtime);
  const bus = createEventBus({ runtime, db: store.db });
  const audit = { receipts: new Map(), ids: new Set(), route: null, stopped: false, denied: false, refused: false };
  let engine;
  try {
    store.setState('chat:expert-route-mode', 'auto');
    store.setState('chat:expert-token-limit', cell.grant.tokens);
    store.setState('chat:expert-dispatch-budget', cell.grant.microUSD);
    engine = createChatEngine({ runtime, store, bus, settings: defaultSettings, requestGrant: cell.grant,
      reserveContinuation: continuationGate(cell, host, audit),
      onRequestRefused: () => { audit.refused = true; },
      executionBackend: () => checksBackend(cell, host, project, audit),
      models: pinnedCatalog(cell, host, store, audit), extensions: [dispatchExtension(cell, audit)] });
    const startedAt = new Date().toISOString();
    audit.deadline = Math.min(Date.now() + cell.slot.timeoutMs, cell.until);
    const start = performance.now();
    const turn = await runTurn(engine, bus, project, cell, audit);
    const result = await score(cell, host, audit, project, turn, store);
    return { ...result, startedAt, elapsedMs: performance.now() - start };
  } finally {
    try { await engine?.close(); } finally { store.db.close(); }
  }
}
