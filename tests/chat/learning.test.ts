/** learning_runs, review triggers and the migration of stored review preferences. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { learningRuns } from '../../src/chat/learning.ts';
import { readMemoryFiles } from '../../src/chat/memory-files.ts';
import { readMemory } from '../../src/chat/memory.ts';
import { isExplicitRemember, isPreference, reviewExtension, shouldReview } from '../../src/chat/review.ts';
import { defaultSettings, loadSettings, openChatStore, SETTINGS_VERSION } from '../../src/chat/store.ts';
import type { ChatSettings, ChatStore, ChildResult, ChildSessionOptions, ConversationContext, Turn, TurnBlock, TurnSummary } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';

mkdirSync(tmpRoot, { recursive: true });
const temp = mkdtempSync(join(tmpRoot, 'harness-learning-'));
const opened: ChatStore[] = [];
const open = (runtime: string) => { const s = openChatStore(runtime); opened.push(s); return s; };
after(() => {
  for (const s of opened) { try { s.db.close(); } catch { /* already closed */ } }
  rmSync(temp, { recursive: true, force: true });
});
let n = 0;
const runtimeDir = () => { const dir = join(temp, `r${++n}`); mkdirSync(dir, { recursive: true }); return dir; };

function settings(learning: Partial<ChatSettings['learning']> = {}): ChatSettings {
  return { ...defaultSettings(), learning: { ...defaultSettings().learning, ...learning } };
}
function summary(opts: { id?: string; text?: string; tools?: number; index?: number; status?: Turn['status'] } = {}): TurnSummary {
  const turn: Turn = {
    id: opts.id ?? `t${++n}`, conversationId: 'c1', userText: opts.text ?? '看看这个函数', attachments: [], modelId: null,
    status: opts.status ?? 'done', blocks: [], usage: null, startedAt: '', endedAt: null, undone: false,
  };
  return { turn, assistantText: '好的。', toolCount: opts.tools ?? 0, userTurnIndex: opts.index ?? 1 };
}
function toolBlock(name: string, args: unknown, result: string): TurnBlock {
  return { kind: 'tool', id: `b${++n}`, name, args, status: 'done', result, startedAt: '', endedAt: '' };
}
const nothing = async (): Promise<ChildResult> => ({ text: '无需保存。', status: 'completed', usage: null, modelId: 'm', blocks: [] });

function harness(runtime: string, store: ChatStore | null, s: ChatSettings, child: (o: ChildSessionOptions) => Promise<ChildResult>, origin = 'user') {
  const spawned: ChildSessionOptions[] = [];
  const blocks: TurnBlock[] = [];
  const ctx = {
    runtime, settings: s, store: store ?? undefined,
    conversation: { id: 'c1', modelId: 'auto/deepseek-v4.1-flash', project: runtime, origin },
    turnId: () => null, access: () => 'edit',
    upsertBlock: (b: TurnBlock) => blocks.push(b),
    spawnChild: (o: ChildSessionOptions) => { spawned.push(o); return child(o); },
  } as unknown as ConversationContext;
  return { ctx, spawned, blocks };
}

/** A child that adds one USER.md entry through the memory tool it was given. */
function writer(text: string) {
  return async (o: ChildSessionOptions): Promise<ChildResult> => {
    const memory = o.customTools!.find((t) => t.name === 'memory')!;
    const args = { target: 'user', action: 'add', text };
    const r = await memory.execute('x', args as never, undefined, undefined, undefined as never);
    const result = r.content[0]?.type === 'text' ? r.content[0].text : '';
    return { text: '已保存', status: 'completed', usage: null, modelId: 'auto/deepseek-v4.1-flash', blocks: [toolBlock('memory', args, result)] };
  };
}

test('settings migration keeps review off when explicitly disabled, and moves the old default interval to 4', () => {
  const runtime = runtimeDir();
  const file = join(runtime, 'chat', 'settings.json');
  mkdirSync(join(runtime, 'chat'), { recursive: true });
  writeFileSync(file, JSON.stringify({ theme: 'dark', learning: { memory: true, skills: true, review: false, reviewModelId: null, nudgeInterval: 8 } }));
  const first = loadSettings(runtime).get();
  assert.equal(first.learning.review, false);
  assert.equal(first.learning.nudgeInterval, 4);
  assert.equal(first.theme, 'dark');
  const stored = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(stored.settingsVersion, SETTINGS_VERSION);
  assert.equal(stored.learning.review, false);

  loadSettings(runtime).update({ learning: { ...first.learning, review: false, nudgeInterval: 8 } });
  const again = loadSettings(runtime).get();
  assert.equal(again.learning.review, false, 'an explicit off after the migration is respected');
  assert.equal(again.learning.nudgeInterval, 8);

  const fresh = runtimeDir();
  assert.equal(loadSettings(fresh).get().learning.nudgeInterval, 4);
  assert.throws(() => readFileSync(join(fresh, 'chat', 'settings.json')), 'a missing file is not created just to stamp a version');
  assert.equal(defaultSettings().learning.review, true);
});

test('preference and explicit-remember cues', () => {
  for (const t of ['以后回复都用中文', '记住：我用 pnpm', '不要再加注释', '我喜欢简短的回答', '下次先跑测试', 'always use tabs', 'never push to main', 'Remember that I use zsh']) assert.ok(isPreference(t), t);
  for (const t of ['帮我看看这个报错', '这个函数做什么', 'run the tests']) assert.ok(!isPreference(t), t);
  assert.ok(isExplicitRemember('记住，代码注释用英文'));
  assert.ok(!isExplicitRemember('以后都用中文'));
});

test('shouldReview names the trigger or the gate that said no; the default interval is 4 turns', () => {
  const s = settings();
  assert.deepEqual(shouldReview(s, summary({ text: '以后都用中文' }), 'user'), { due: true, reason: 'preference', skip: null, explicit: false });
  assert.equal(shouldReview(s, summary({ text: '记住这个' }), 'user').explicit, true);
  assert.equal(shouldReview(s, summary({ tools: 3 }), 'user').reason, 'tools');
  assert.equal(shouldReview(s, summary({ tools: 2 }), 'user').skip, 'no-trigger');
  assert.equal(shouldReview(s, summary({ index: 4 }), 'user').reason, 'interval');
  assert.equal(shouldReview(s, summary({ index: 8 }), 'user').reason, 'interval');
  assert.equal(shouldReview(s, summary({ index: 3 }), 'user').skip, 'no-trigger');
  assert.equal(shouldReview(settings({ review: false }), summary({ tools: 9 }), 'user').skip, 'review-off');
  assert.equal(shouldReview(settings({ memory: false, skills: false }), summary({ tools: 9 }), 'user').skip, 'disabled');
  assert.equal(shouldReview(s, summary({ tools: 9 }), 'cron:j').skip, 'origin');
  assert.equal(shouldReview(s, summary({ tools: 9, status: 'error' }), 'user').skip, 'status');
});

test('a proposed memory has its own outcome and retains review provenance', async () => {
  const runtime = runtimeDir();
  const store = open(runtime);
  const h = harness(runtime, store, settings(), writer('回复都用简体中文'));
  const ext = reviewExtension({ background: false });
  await ext.afterTurn!(h.ctx, summary({ id: 'turn-w', text: '记住：回复都用简体中文' }));
  const [run] = learningRuns(store.db).list(5);
  assert.equal(run?.outcome, 'proposed');
  assert.equal(run?.reason, 'preference');
  assert.equal(run?.turnId, 'turn-w');
  assert.equal(run?.modelId, 'auto/deepseek-v4.1-flash');
  assert.deepEqual(run?.added, []);
  assert.deepEqual(run?.memoryProposals, [{ target: 'user', action: 'add', text: '回复都用简体中文' }]);
  assert.equal(readMemory(runtime).user, '');
  const entry = readMemoryFiles(runtime).entries.find(row => row.status === 'proposed');
  assert.equal(entry?.text, '回复都用简体中文');
  assert.ok(entry?.source_events.includes(run!.id));
  assert.ok(entry?.source_events.includes('turn-w'));
  assert.match(h.blocks[0]?.kind === 'notice' ? h.blocks[0].text : '', /记忆建议待审批/);
});

test('successful skill tool receipts distinguish skill-only and mixed reviews', async () => {
  for (const includeMemory of [false, true]) {
    const runtime = runtimeDir(), store = open(runtime);
    const h = harness(runtime, store, settings(), async opts => {
      if (includeMemory) await writer('偏好周报')(opts);
      const skill = opts.customTools!.find(t => t.name === 'skill_manage')!;
      const args = { action: 'create', name: 'check-build', content: '---\nname: check-build\ndescription: Check the build\n---\nRun the build.' };
      const result = await skill.execute('s', args as never, undefined, undefined, undefined as never);
      assert.equal((result.details as { changed: boolean }).changed, true);
      return nothing(); // The authoritative writes precede the child summary.
    });
    const result = await reviewExtension().reviewNow(h.ctx, summary());
    const persisted = learningRuns(store.db).get(result.run!.id)!;
    assert.equal(persisted.outcome, includeMemory ? 'mixed' : 'applied');
    assert.equal(result.outcome, persisted.outcome);
    assert.deepEqual(persisted.skills, [{ name: 'check-build', action: 'create' }]);
    assert.equal(persisted.memoryProposals?.length ?? 0, includeMemory ? 1 : 0);
    assert.match(result.notice!, /已写入：技能 check-build/);
    assert.equal(result.notice!.includes('待审批'), includeMemory);
  }
});

test('a review that writes nothing records nothing; failures record error; neither posts a notice', async () => {
  const runtime = runtimeDir();
  const store = open(runtime);
  const ok = harness(runtime, store, settings(), nothing);
  await reviewExtension({ background: false }).afterTurn!(ok.ctx, summary({ tools: 3 }));
  const failed = harness(runtime, store, settings(), async () => { throw new Error('model down'); });
  await reviewExtension({ background: false }).afterTurn!(failed.ctx, summary({ tools: 3 }));
  const runs = learningRuns(store.db).list(5);
  assert.deepEqual(runs.map((r) => r.outcome), ['error', 'nothing']);
  assert.match(runs[0]?.error ?? '', /model down/);
  assert.equal(ok.blocks.length + failed.blocks.length, 0);
});

test('skipped decisions are logged with the gate, rate-limited per conversation and gate', async () => {
  const runtime = runtimeDir();
  const store = open(runtime);
  let clock = 1_000_000;
  const ext = reviewExtension({ background: false, now: () => clock });
  const h = harness(runtime, store, settings({ review: false }), nothing);
  await ext.afterTurn!(h.ctx, summary({ tools: 9 }));
  await ext.afterTurn!(h.ctx, summary({ tools: 9 }));
  clock += 11 * 60 * 1000;
  await ext.afterTurn!(h.ctx, summary({ tools: 9 }));
  const quiet = harness(runtime, store, settings(), nothing);
  await ext.afterTurn!(quiet.ctx, summary({ text: '这个函数做什么' }));
  const runs = learningRuns(store.db).list(10);
  assert.deepEqual(runs.map((r) => r.outcome), ['skipped:no-trigger', 'skipped:review-off', 'skipped:review-off']);
  assert.equal(h.spawned.length + quiet.spawned.length, 0);
});

test('at most one review per turn and a 2-minute cooldown, which an explicit 记住 bypasses', async () => {
  const runtime = runtimeDir();
  const store = open(runtime);
  let clock = 5_000_000;
  const ext = reviewExtension({ background: false, now: () => clock });
  const h = harness(runtime, store, settings(), nothing);
  const first = summary({ tools: 3 });
  await ext.afterTurn!(h.ctx, first);
  await ext.afterTurn!(h.ctx, first);
  assert.equal(h.spawned.length, 1, 'the same turn is reviewed once');
  clock += 60_000;
  await ext.afterTurn!(h.ctx, summary({ tools: 5 }));
  assert.equal(h.spawned.length, 1, 'cooldown');
  await ext.afterTurn!(h.ctx, summary({ text: '记住：测试用 node --test' }));
  assert.equal(h.spawned.length, 2, 'explicit 记住 bypasses the cooldown');
  clock += 121_000;
  await ext.afterTurn!(h.ctx, summary({ tools: 4 }));
  assert.equal(h.spawned.length, 3);
  assert.ok(learningRuns(store.db).list(10).some((r) => r.outcome === 'skipped:cooldown' && r.reason === 'tools'));
});

test('reviewNow ignores the trigger rules and review-off, records manual, and refuses a turn already reviewed', async () => {
  const runtime = runtimeDir();
  const store = open(runtime);
  const ext = reviewExtension({ background: false });
  const h = harness(runtime, store, settings({ review: false }), nothing);
  const s = summary({ text: '这个函数做什么' });
  const result = await ext.reviewNow(h.ctx, s);
  assert.equal(result.outcome, 'nothing');
  assert.equal(result.run?.reason, 'manual');
  const second = await ext.reviewNow(h.ctx, s);
  assert.equal(second.outcome, 'skipped:already-reviewed');
  assert.equal(h.spawned.length, 1);
});

test('a run still marked running when the log is reopened becomes an error', () => {
  const runtime = runtimeDir();
  const store = open(runtime);
  const started = learningRuns(store.db).start({ conversationId: 'c1', turnId: 't', reason: 'tools', modelId: null });
  store.db.close();
  const reopened = open(runtime);
  const row = learningRuns(reopened.db).get(started.id);
  assert.equal(row?.outcome, 'error');
});
