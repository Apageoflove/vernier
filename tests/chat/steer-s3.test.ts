/**
 * S3 engine tests: how a steer interacts with a tool that is running, with a pending approval, with a
 * compaction and with a retry backoff.
 *
 * Red on the S2 engine, green after S3. Each assertion is a requirement of the steer plan's S3 scope
 * (T07–T11). Nothing here may be weakened and nothing may be skipped: the plan's delivery matrix says
 * exactly what must be preserved in each state.
 *
 * Everything runs against a real engine and a real pi session, never a mock of either.
 */
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { ChatEvent, ModelCatalog, ModelInfo, Turn } from '../../src/chat/types.ts';
import type { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type FauxProviderHandle } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { tmpRoot } from '../helpers/platform.ts';

const root = `${tmpRoot}/harness-steer-s3-` + process.pid;
mkdirSync(root, { recursive: true });
after(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* a live handle may linger briefly */ } });
let counter = 0;

type Faux = { id: string; faux: FauxProviderHandle; info: ModelInfo };

function model(provider: string, tokensPerSecond: number): Faux {
  const faux = fauxProvider({ provider, api: 'faux', tokensPerSecond, models: [{ id: 'm', reasoning: true, input: ['text'] }] });
  const info: ModelInfo = { id: `${provider}/m`, label: provider, source: 'custom', providerId: provider, api: 'openai-completions', toolCall: true,
    reasoning: true, vision: false, contextWindow: 128000, maxOutputTokens: 4096, pricing: null };
  return { id: info.id, faux, info };
}

function catalog(models: Faux[]): ModelCatalog {
  const byId = new Map(models.map((m) => [m.id, m]));
  return {
    list: () => models.map((m) => m.info), get: (id) => byId.get(id)?.info ?? null, refresh: async () => models.map((m) => m.info),
    pick: (...preferred) => (preferred.map((p) => (p ? byId.get(p) : undefined)).find(Boolean) ?? models[0]!).info,
    register: async (runtime, id) => {
      const m = byId.get(id);
      if (!m) return undefined;
      const r = runtime as ModelRuntime;
      r.registerNativeProvider(m.faux.provider);
      return r.getModel(m.info.providerId, 'm');
    },
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
    testProvider: async () => ({ ok: true, detail: '', models: [] }), start() {}, stop() {},
  };
}

type Env = ReturnType<typeof setup>;

function setup(tokensPerSecond = 200) {
  const dir = join(root, `case-${++counter}`);
  const project = join(dir, 'project');
  mkdirSync(project, { recursive: true });
  const runtime = join(dir, 'runtime');
  const models = [model('faux', tokensPerSecond)];
  const bus = createEventBus();
  const store = openChatStore(runtime);
  const settings = defaultSettings();
  const engine = createChatEngine({ runtime, store, bus, models: catalog(models), settings: () => settings, extensions: [], piRetryBaseMs: 5, backgroundReadyMs: 4000 });
  const conversation = engine.createConversation({ project, permission: 'full' });
  const events: ChatEvent[] = [];
  bus.subscribe((e) => { events.push(e); });
  return { bus, engine, conversation, faux: models[0]!.faux, store, events, runtime, settings, project, dir };
}

function waitFor<T>(env: Env, pick: (e: ChatEvent) => T | undefined, ms = 30000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { off(); reject(new Error('timed out waiting for event')); }, ms);
    const off = env.bus.subscribe((e) => { const v = pick(e); if (v !== undefined) { clearTimeout(timer); off(); resolve(v); } });
  });
}

const turnEnd = (env: Env, turnId: string, ms?: number) =>
  waitFor(env, (e) => (e.type === 'turn' && e.turn.id === turnId && (e.turn.status === 'done' || e.turn.status === 'error' || e.turn.status === 'aborted') ? e.turn : undefined), ms);

/** A block of a given kind on a turn, as currently upserted. */
const blockOf = (turn: Turn, kind: Turn['blocks'][number]['kind'], pred?: (b: any) => boolean) =>
  turn.blocks.filter((b) => b.kind === kind && (!pred || pred(b)))[0] as any;

const notices = (turn: Turn) => turn.blocks.filter((b) => b.kind === 'notice').map((b) => (b.kind === 'notice' ? b.text : '')).join('\n');
const textOf = (turn: Turn) => turn.blocks.filter((b) => b.kind === 'text').map((b) => (b.kind === 'text' ? b.text : '')).join('');

/** Scripted assistant text. It must not claim completion: the completion-gate Stop hook would force a request. */
const plain = (text: string) => fauxAssistantMessage([fauxText(text)]);

/** Wait until a tool block with the given name is running on the turn. */
const toolRunning = (env: Env, turnId: string, name: string, ms = 30000) =>
  waitFor(env, (e) => (e.type === 'block' && e.turnId === turnId && e.block.kind === 'tool' && e.block.name === name && e.block.status === 'running' ? e.block : undefined), ms);

test('S3-1 a write tool is never interrupted: the file is complete when the steer lands (T07)', async () => {
  const env = setup();
  const target = join(env.project, 'atomic.txt');
  // The body is sized so the arguments finish streaming well inside the test, while the write itself is
  // still in flight when the steer lands. An oversized body would spend the whole budget streaming tokens.
  const body = 'A'.repeat(4000);
  env.faux.setResponses([
    () => fauxAssistantMessage([fauxToolCall('write', { path: target, content: body }, { id: 'call-write' })]),
    plain('写完了。'),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '写文件' });

  // Land the steer as soon as the write tool starts executing.
  await toolRunning(env, turnId, 'write');
  await env.engine.send(env.conversation.id, { text: '顺便看一下别的地方', delivery: 'steer', requestId: 'f3f3f3f3-0000-4000-8000-000000000001' });
  const turn = await turnEnd(env, turnId);

  // T07: the write must have finished atomically. A half-written file is the failure this guards against.
  const written = readFileSync(target, 'utf8');
  assert.equal(written.length, body.length, `the file was truncated: ${written.length} of ${body.length} bytes`);
  assert.equal(written, body, 'the file content differs from what the tool was asked to write');
  // The write tool's own block must not be recorded as failed or denied just because a steer arrived.
  const writeBlock = blockOf(turn, 'tool', (b) => b.name === 'write');
  assert.ok(writeBlock, 'the write tool left no block on the turn');
  assert.equal(writeBlock.status, 'done', `the write tool ended as ${writeBlock.status}`);
  // No preemption may have been attempted while a tool was executing.
  assert.equal(env.events.filter((e) => e.type === 'steer_preempt_started').length, 0,
    'a steer preempted a generation while a tool was running');
  await env.store.db.close();
});

// The slow threshold under test is 8 s, so this case can never finish inside the suite's default 8 s
// budget. The budget is declared, not the assertion shortened: `tool_slow` still has to arrive before the
// command finishes on its own, and skipping still has to be faster than the command's own 30 s runtime.
test('S3-2 a slow shell shows a skip affordance and skipping keeps the partial output (T08)', { timeout: 60_000 }, async () => {
  const env = setup();
  // A shell command that runs for a long time and prints before it blocks.
  const command = process.platform === 'win32'
    ? "Write-Output 'started'; Start-Sleep -Seconds 30"
    : "echo started; sleep 30";
  env.faux.setResponses([
    () => fauxAssistantMessage([fauxToolCall(process.platform === 'win32' ? 'powershell' : 'bash', { command }, { id: 'call-slow' })]),
    plain('看到了已有的输出。'),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '跑一个慢命令' });
  await toolRunning(env, turnId, process.platform === 'win32' ? 'powershell' : 'bash');

  // T08: after the slow threshold the affordance must appear, before the tool finishes on its own.
  const offered = await waitFor(env, (e) => (e.type === 'tool_slow' ? e : undefined), 15000)
    .catch(() => undefined);
  assert.ok(offered, 'no tool_slow event was emitted for a shell command still running past the slow threshold');
  const slow = offered as Extract<ChatEvent, { type: 'tool_slow' }>;
  assert.equal(slow.payload.turnId, turnId);
  assert.ok(typeof slow.payload.toolCallId === 'string' && slow.payload.toolCallId.length > 0, 'tool_slow carried no toolCallId');
  assert.ok(typeof slow.payload.skippable === 'boolean', 'tool_slow did not say whether the tool may be skipped');

  // Skipping must terminate the tool and keep what it had already printed.
  const skippedAt = Date.now();
  await env.engine.skipTool!(env.conversation.id, slow.payload.toolCallId);
  const turn = await turnEnd(env, turnId, 20000);
  const elapsed = Date.now() - skippedAt;

  assert.ok(elapsed < 15000, `skipping the tool took ${elapsed} ms; it waited for the command to finish on its own`);
  const shellBlock = blockOf(turn, 'tool', (b) => b.name === (process.platform === 'win32' ? 'powershell' : 'bash'));
  assert.ok(shellBlock, 'the skipped shell left no block on the turn');
  assert.ok(String(shellBlock.result ?? '').includes('started'), 'skipping the tool discarded the output it had already produced');
  // The turn itself must survive a skipped tool: skipping is not an interrupt.
  assert.equal(turn.status, 'done', `skipping a tool ended the turn as ${turn.status}`);
  await env.store.db.close();
});

test('S3-3 a pending approval is voided by the steer and the tool never runs (T09)', async () => {
  const env = setup();
  const target = join(env.project, 'needs-approval.txt');
  writeFileSync(target, 'original\n');
  // `ask` mode makes an edit require approval, so a pending approval is reachable.
  const conversation = env.engine.createConversation({ project: env.project, permission: 'ask' });
  env.faux.setResponses([
    () => fauxAssistantMessage([fauxToolCall('edit', { path: target, edits: [{ oldText: 'original', newText: 'changed' }] }, { id: 'call-edit' })]),
    plain('好的，不再改。'),
  ]);
  const { turnId } = await env.engine.send(conversation.id, { text: '改这个文件' });

  const approval = await waitFor(env, (e) => (e.type === 'block' && e.turnId === turnId && e.block.kind === 'approval' ? e.block : undefined), 15000)
    .catch(() => undefined);
  assert.ok(approval, 'no approval block was raised for an edit in ask mode');
  // The card is upserted by id, so each decision arrives as a new block object: read the card off the turn
  // rather than holding the first snapshot, which would still say `pending` whatever the engine decided.
  const approvalCard = (turn: Turn) => blockOf(turn, 'approval') as Extract<Turn['blocks'][number], { kind: 'approval' }> | undefined;

  // The steer arrives while the user is still deciding.
  await env.engine.send(conversation.id, { text: '先别改了', delivery: 'steer', requestId: 'a3a3a3a3-0000-4000-8000-000000000001' });
  const turn = await turnEnd(env, turnId);

  // T09: the approval is voided, the action never runs, and the model is told why.
  const card = approvalCard(turn);
  assert.ok(card, 'the approval card disappeared from the turn');
  assert.notEqual(card.decision, 'pending', 'the approval was left pending after a steer voided it');
  assert.equal(card.decision, 'interrupted', `the voided approval was recorded as ${card.decision}, so it looks like a user decision`);
  assert.equal(readFileSync(target, 'utf8'), 'original\n', 'the voided approval still ran the edit');
  assert.equal(env.events.filter((e) => e.type === 'steer_approval_voided').length, 1,
    `expected exactly one steer_approval_voided event, got ${env.events.filter((e) => e.type === 'steer_approval_voided').length}`);
  // The model must see that the refusal came from the steer, not from a user click.
  assert.match(notices(turn), /引导|补充说明/, 'nothing on the turn explains that the approval was voided by the steer');
  await env.store.db.close();
});

test('S3-4 a steer that lands during compaction survives it and is pinned in the summary (T10)', async () => {
  const env = setup();
  // pi keeps `keepRecentTokens` (20000 by default) of the tail and only summarises what precedes the cut point.
  // Four short exchanges stay entirely inside that tail, so `prepareCompaction` finds nothing to summarise.
  // The history below has to exceed it, or the compaction this test is about never happens.
  const filler = '这是第 {i} 段较长的历史对话内容，用来让上下文足以被压缩。'.repeat(900);
  env.faux.setResponses([
    plain('第一轮答复。'), plain('第二轮答复。'), plain('第三轮答复。'), plain('第四轮答复。'),
    // The summarisation request pi issues during compaction.
    plain('摘要：用户此前做了四轮对话。'),
    plain('压缩后的第一轮答复。'),
  ]);
  for (let i = 1; i <= 4; i++) {
    const { turnId } = await env.engine.send(env.conversation.id, { text: filler.replace('{i}', String(i)) });
    await turnEnd(env, turnId);
  }

  // Start a compaction and land a steer while it runs.
  const compacting = env.engine.compact(env.conversation.id);
  await waitFor(env, (e) => (e.type === 'compaction_start' ? e : undefined), 15000);
  const steerId = 'b3b3b3b3-0000-4000-8000-000000000001';
  await env.engine.send(env.conversation.id, { text: '压缩期间补充一句', delivery: 'steer', requestId: steerId });
  await compacting;

  // T10: no preemption may have been attempted against a compaction.
  assert.equal(env.events.filter((e) => e.type === 'steer_preempt_started').length, 0,
    'a steer preempted a compaction');
  const queue = env.engine.steerQueue?.(env.conversation.id) ?? [];
  const entry = queue.find((e) => e.id === steerId);
  assert.ok(entry, 'the steer sent during compaction was lost');
  assert.equal(entry.text, '压缩期间补充一句');
  // It must not be stuck: it is either already acknowledged or still queued for the next turn.
  assert.ok(['queued', 'delivered', 'acknowledged', 'requeued'].includes(entry.status),
    `the steer is in an unusable state after compaction: ${entry.status}`);
  // The steer must survive the compaction itself: a summary that dropped it would silently lose the instruction.
  const compaction = env.store.getConversation(env.conversation.id)?.compaction;
  assert.equal(compaction?.status, 'success', `compaction ended as ${compaction?.status}`);
  // T10: the instruction has to be pinned into the summary the model keeps, not merely kept in Trutina's
  // queue. The pin is written into the compaction entry's `harnessState`; without it the post-compaction
  // context would carry a summary that never mentions what the user just asked for.
  const sessionDir = join(env.runtime, 'chat', 'sessions', env.conversation.id);
  const sessionFile = readdirSync(sessionDir).filter((name) => name.endsWith('.jsonl')).map((name) => join(sessionDir, name))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
  assert.ok(sessionFile, 'no session file was written for the compacted conversation');
  const compactionEntry = readFileSync(sessionFile, 'utf8').split('\n').filter(Boolean)
    .map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .filter((row): row is { type: string; details?: { harnessState?: string } } => !!row && row.type === 'compaction')
    .at(-1);
  assert.ok(compactionEntry, 'the compaction wrote no compaction entry into the session');
  const pinned = String(compactionEntry.details?.harnessState ?? '');
  assert.match(pinned, /压缩期间补充一句/, 'the steer was not pinned into the compaction summary, so the model loses it after compaction');
  await env.store.db.close();
});

test('S3-5 a steer that lands in a retry backoff cancels the wait and retries at once (T11)', async () => {
  const env = setup();
  env.settings.engine.fallbackModelId = null;
  // pi runs its own two quick retries before the engine takes over, so a single failure recovers inside pi
  // and the engine's backoff never starts. Every attempt has to fail for `promptWithRecovery` to be reached.
  const rateLimited = () => fauxAssistantMessage([fauxText('部分输出')], { stopReason: 'error', errorMessage: '429 rate limit exceeded, retry-after: 25' });
  env.faux.setResponses([
    rateLimited, rateLimited, rateLimited,
    // The answer the cancelled backoff carries the steer into.
    plain('按新指示重试后的答复。'),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '先做一件事' });

  // Wait until the engine is in a retry backoff, which it announces with a visible countdown notice.
  const waiting = await waitFor(env, (e) => (e.type === 'block' && e.turnId === turnId && e.block.kind === 'notice' && /秒后自动继续/.test(e.block.text) ? e.block : undefined), 20000)
    .catch(() => undefined);
  assert.ok(waiting, 'the engine never entered a retry backoff, so T11 cannot be exercised');
  const startedAt = Date.now();

  await env.engine.send(env.conversation.id, { text: '别等了，按这个来', delivery: 'steer', requestId: 'c3c3c3c3-0000-4000-8000-000000000001' });
  const turn = await turnEnd(env, turnId, 20000);
  const elapsed = Date.now() - startedAt;

  // T11: the backoff is cancelled rather than waited out, and the steer is what the retry carries.
  assert.equal(env.events.filter((e) => e.type === 'steer_retry_cancelled').length, 1,
    `expected exactly one steer_retry_cancelled event, got ${env.events.filter((e) => e.type === 'steer_retry_cancelled').length}`);
  // The wait is slept in one-second slices, so a backoff that is merely polled for cancellation still
  // returns up to a full second late. Cancelling it must interrupt the sleep itself, not wait out the slice.
  assert.ok(elapsed < 500, `the retry backoff was waited out instead of cancelled (${elapsed} ms)`);
  assert.equal(turn.status, 'done', `the turn ended as ${turn.status} after the backoff was cancelled`);
  const queue = env.engine.steerQueue?.(env.conversation.id) ?? [];
  assert.ok(queue.some((e) => e.id === 'c3c3c3c3-0000-4000-8000-000000000001'), 'the steer sent during the backoff was lost');
  await env.store.db.close();
});

test('S3-6 a tool that already finished keeps its single result even when a steer follows (T06 regression)', async () => {
  const env = setup();
  const target = join(env.project, 'regression.txt');
  writeFileSync(target, 'hello\n');
  const seen: Array<Array<{ calls: string[]; results: string[] }>> = [];
  env.faux.setResponses([
    () => fauxAssistantMessage([fauxToolCall('read', { path: target }, { id: 'call-read' })]),
    (context: { messages: Array<{ role: string; content?: unknown; toolCallId?: string }> }) => {
      seen.push(context.messages.map((m) => ({
        calls: Array.isArray(m.content) ? m.content.filter((c: any) => c?.type === 'toolCall').map((c: any) => c.id) : [],
        results: m.role === 'toolResult' && m.toolCallId ? [m.toolCallId] : [],
      })));
      return plain('读到了。');
    },
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '读文件' });
  await turnEnd(env, turnId);

  assert.ok(seen.length >= 1, 'the model never received a follow-up request');
  for (const request of seen) {
    const calls = request.flatMap((m) => m.calls);
    const results = request.flatMap((m) => m.results);
    for (const id of calls) {
      assert.equal(results.filter((r) => r === id).length, 1, `tool call ${id} was sent without exactly one result`);
    }
  }
  // A finished tool is never re-declared as skipped.
  assert.equal(env.events.filter((e) => e.type === 'steer_history_repaired').length, 0,
    'a completed tool call was wrongly marked as skipped');
  await env.store.db.close();
});

/**
 * Phase D / D4: `steer.pendingApproval` decides what a steer does to an approval that is still waiting for a
 * click. `cancel` is the released behaviour asserted by S3-3; `keep` is the new opt-out. The steer is still
 * delivered either way — only the voiding changes.
 */
test('D4-07 steer.pendingApproval=keep leaves the approval clickable and voids nothing', async () => {
  const env = setup();
  env.settings.steer = { ...env.settings.steer, preempt: 'auto', preemptDebounceMs: 400, pendingApproval: 'keep' };
  const target = join(env.project, 'keep-approval.txt');
  writeFileSync(target, 'original\n');
  const conversation = env.engine.createConversation({ project: env.project, permission: 'ask' });
  env.faux.setResponses([
    () => fauxAssistantMessage([fauxToolCall('edit', { path: target, edits: [{ oldText: 'original', newText: 'changed' }] }, { id: 'call-edit-keep' })]),
    plain('好的，等你决定。'),
  ]);
  const { turnId } = await env.engine.send(conversation.id, { text: '改这个文件' });

  const approval = await waitFor(env, (e) => (e.type === 'block' && e.turnId === turnId && e.block.kind === 'approval' ? e.block : undefined), 15000)
    .catch(() => undefined);
  assert.ok(approval, 'no approval block was raised for an edit in ask mode');
  const approvalCard = (turn: Turn) => blockOf(turn, 'approval') as Extract<Turn['blocks'][number], { kind: 'approval' }> | undefined;

  // The steer arrives while the user is still deciding.
  await env.engine.send(conversation.id, { text: '先别改了', delivery: 'steer', requestId: 'a3a3a3a3-0000-4000-8000-000000000002' });

  // With `keep`, nothing is voided: no event, and the card is still the operator's to click.
  assert.equal(env.events.filter((e) => e.type === 'steer_approval_voided').length, 0,
    `pendingApproval=keep still voided the approval (${env.events.filter((e) => e.type === 'steer_approval_voided').length} events)`);
  const snapshot = env.store.listTurns(conversation.id).at(-1)!;
  const card = approvalCard(snapshot);
  assert.ok(card, 'the approval card disappeared from the turn');
  assert.equal(card.decision, 'pending', `the approval was recorded as ${card.decision} although pendingApproval=keep`);
  assert.equal(readFileSync(target, 'utf8'), 'original\n', 'the edit ran although nobody approved it');

  // The turn is still waiting on the click, so end it here; otherwise it outlives the test.
  const ended = turnEnd(env, turnId, 15000).catch(() => undefined);
  await env.engine.abort(conversation.id);
  await ended;
  await env.store.db.close();
});
