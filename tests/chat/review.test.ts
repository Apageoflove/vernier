/** Tests for background review: trigger rules, child options, notice block, failure isolation. */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { after, test } from "node:test";
import { readMemoryFiles } from "../../src/chat/memory-files.ts";
import { readMemory } from "../../src/chat/memory.ts";
import { TRANSCRIPT_CAP, buildTranscript, isCorrection, reviewExtension, runReview } from "../../src/chat/review.ts";
import type { ChatSettings, ChildResult, ChildSessionOptions, ConversationContext, Turn, TurnBlock, TurnSummary } from "../../src/chat/types.ts";
import { tmpRoot } from '../helpers/platform.ts';

const made: string[] = [];
async function tempRuntime(): Promise<string> {
  await mkdir(tmpRoot, { recursive: true });
  const dir = await mkdtemp(join(tmpRoot, "harness-chat-review-"));
  made.push(dir);
  return dir;
}
after(async () => { for (const dir of made) await rm(dir, { recursive: true, force: true }); });

function settings(learning: Partial<ChatSettings["learning"]> = {}): ChatSettings {
  return { learning: { memory: true, skills: true, review: true, reviewModelId: null, nudgeInterval: 5, ...learning } } as ChatSettings;
}
function toolBlock(name: string, args: unknown, status: "done" | "error" = "done", result = "ok"): TurnBlock {
  return { kind: "tool", id: `b-${Math.random()}`, name, args, status, result, startedAt: "", endedAt: "" };
}
function summary(opts: { userText?: string; toolCount?: number; index?: number; status?: Turn["status"] } = {}): TurnSummary {
  const toolCount = opts.toolCount ?? 0;
  const turn = {
    id: "turn-1", conversationId: "c1", userText: opts.userText ?? "帮我看看这个函数", attachments: [], modelId: null,
    status: opts.status ?? "done", blocks: Array.from({ length: toolCount }, () => toolBlock("read", { path: "a" })),
    usage: null, startedAt: "", endedAt: null, undone: false,
  } satisfies Turn;
  return { turn, assistantText: "已经看过了。", toolCount, userTurnIndex: opts.index ?? 1 };
}

type Harness = { ctx: ConversationContext; spawned: ChildSessionOptions[]; blocks: TurnBlock[] };
function harness(runtime: string, s: ChatSettings, child: (o: ChildSessionOptions) => Promise<ChildResult>, origin = "user"): Harness {
  const spawned: ChildSessionOptions[] = [];
  const blocks: TurnBlock[] = [];
  const ctx = {
    runtime, settings: s,
    conversation: { id: "c1", modelId: "auto/deepseek-v4.1-flash", project: "E:/agent/harness", origin },
    turnId: () => null,
    upsertBlock: (b: TurnBlock) => blocks.push(b),
    spawnChild: (o: ChildSessionOptions) => { spawned.push(o); return child(o); },
  } as unknown as ConversationContext;
  return { ctx, spawned, blocks };
}
const nothing = async (): Promise<ChildResult> => ({ text: "无需保存。", status: "completed", usage: null, modelId: "m", blocks: [] });

test("correction detection avoids common false positives", () => {
  for (const t of ["不对，应该用 npm", "错了", "别再加注释了", "不是这个文件", "以后都先给结论", "don't do that"]) assert.ok(isCorrection(t), t);
  for (const t of ["区别是什么", "是不是这样做", "特别好", "帮我写个脚本"]) assert.ok(!isCorrection(t), t);
});

test("turn with >= 3 tool calls spawns a reviewer with the learning tools and posts a notice", async () => {
  const runtime = await tempRuntime();
  const h = harness(runtime, settings({ reviewModelId: "auto/cheap" }), async (o) => {
    const memory = o.customTools!.find((t) => t.name === "memory")!;
    const args = { target: "user", action: "add", text: "用户偏好先给结论" };
    const r = await memory.execute("x", args as never, undefined, undefined, undefined as never);
    const result = r.content[0]?.type === "text" ? r.content[0].text : "";
    return { text: "已保存", status: "completed", usage: null, modelId: "auto/cheap", blocks: [toolBlock("memory", args, "done", result)] };
  });
  const ext = reviewExtension({ background: false });
  await ext.afterTurn!(h.ctx, summary({ toolCount: 3 }));
  assert.equal(h.spawned.length, 1);
  const o = h.spawned[0]!;
  assert.equal(o.usageStage, "review");
  assert.deepEqual(o.tools, []);
  assert.deepEqual(o.customTools!.map((t) => t.name), ["memory", "skill_view", "skill_manage"]);
  assert.equal(o.permission, "auto-edit");
  assert.equal(o.modelId, "auto/cheap");
  assert.equal(o.cwd, runtime);
  assert.match(o.prompt, /帮我看看这个函数/);
  assert.match(o.prompt, /复盘/);
  assert.equal(readMemory(runtime).user, "");
  assert.ok(readMemoryFiles(runtime).entries.some(e => e.status === "proposed" && e.text === "用户偏好先给结论"));
  assert.equal(h.blocks.length, 1);
  const notice = h.blocks[0]!;
  assert.equal(notice.kind, "notice");
  assert.equal(notice.id, "review:turn-1");
  assert.match(notice.kind === "notice" ? notice.text : "", /^复盘结果：记忆建议待审批：用户画像新增「用户偏好先给结论」/);
});

test("null reviewModelId falls back to the conversation model; disabled stores drop their tools", async () => {
  const runtime = await tempRuntime();
  const h = harness(runtime, settings({ skills: false }), nothing);
  await reviewExtension({ background: false }).afterTurn!(h.ctx, summary({ toolCount: 5 }));
  assert.equal(h.spawned[0]!.modelId, "auto/deepseek-v4.1-flash");
  assert.deepEqual(h.spawned[0]!.customTools!.map((t) => t.name), ["memory"]);
  assert.equal(h.blocks.length, 0, "no notice when nothing changed");
});

test("corrections and the nudge interval trigger; quiet turns do not", async () => {
  const runtime = await tempRuntime();
  const cases: Array<[TurnSummary, number]> = [
    [summary({ userText: "不对，应该先跑测试" }), 1],
    [summary({ index: 5 }), 1],
    [summary({ index: 4 }), 0],
    [summary({ toolCount: 2 }), 0],
    [summary({ toolCount: 4, status: "error" }), 0],
  ];
  for (const [s, expected] of cases) {
    const h = harness(runtime, settings(), nothing);
    await reviewExtension({ background: false }).afterTurn!(h.ctx, s);
    assert.equal(h.spawned.length, expected, JSON.stringify({ text: s.turn.userText, i: s.userTurnIndex, n: s.toolCount, st: s.turn.status }));
  }
});

test("review disabled, both stores disabled, or cron origin never spawn", async () => {
  const runtime = await tempRuntime();
  for (const [s, origin] of [[settings({ review: false }), "user"], [settings({ memory: false, skills: false }), "user"], [settings(), "cron:job1"]] as const) {
    const h = harness(runtime, s, nothing, origin);
    await reviewExtension({ background: false }).afterTurn!(h.ctx, summary({ toolCount: 9 }));
    assert.equal(h.spawned.length, 0);
  }
});

test("child failures never throw and background mode returns before the child finishes", async () => {
  const runtime = await tempRuntime();
  const failing = harness(runtime, settings(), async () => { throw new Error("model down"); });
  await reviewExtension({ background: false }).afterTurn!(failing.ctx, summary({ toolCount: 3 }));
  assert.equal(failing.blocks.length, 0);

  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const slow = harness(runtime, settings(), async () => { await gate; return nothing(); });
  const ext = reviewExtension();
  await ext.afterTurn!(slow.ctx, summary({ toolCount: 3 }));
  await ext.afterTurn!(slow.ctx, summary({ toolCount: 3 }));
  assert.equal(slow.spawned.length, 1, "one review at a time per conversation");
  release();
  await ext.idle();
});

test('failed skill calls and duplicate memory proposals do not count as writes', async () => {
  const h = harness(await tempRuntime(), settings(), async opts => {
    const memory = opts.customTools!.find(t => t.name === 'memory')!;
    const args = {target:'user', action:'add', text:'重复提案'};
    await memory.execute('one', args as never, undefined, undefined, undefined as never);
    const duplicate = await memory.execute('two', args as never, undefined, undefined, undefined as never);
    assert.equal((duplicate.details as {changed:boolean}).changed, false);
    const manage = opts.customTools!.find(t => t.name === 'skill_manage')!;
    const failed = await manage.execute('bad', {action:'patch',name:'missing'} as never, undefined, undefined, undefined as never);
    assert.equal((failed.details as {ok:boolean}).ok, false);
    return nothing();
  });
  const result = await runReview(h.ctx, summary());
  assert.equal(result.outcome, 'proposed');
  assert.equal(result.changes.memoryProposals?.length, 1);
  assert.deepEqual(result.changes.skills, []);
  assert.doesNotMatch(result.notice!, /已写入|missing/);
});

test("transcript lists tools and stays under the cap", () => {
  const s = summary({ toolCount: 2, userText: "问".repeat(20000) });
  s.assistantText = "答".repeat(20000);
  const t = buildTranscript(s);
  assert.ok(t.length <= TRANSCRIPT_CAP);
  assert.match(t, /read×2/);
});


test("bot origins and read-only turns never spawn a review", async () => {
  const runtime = await tempRuntime();
  const bot = harness(runtime, settings(), nothing, "bot:telegram:42");
  await reviewExtension({ background: false }).afterTurn!(bot.ctx, summary({ toolCount: 9, userText: "不对" }));
  assert.equal(bot.spawned.length, 0);
  const ro = harness(runtime, settings(), nothing);
  (ro.ctx as { access: () => "read" | "edit" }).access = () => "read";
  await reviewExtension({ background: false }).afterTurn!(ro.ctx, summary({ toolCount: 9 }));
  assert.equal(ro.spawned.length, 0);
});

test('corrections-only ignores tool and interval triggers and allows a correction', async () => {
  const h = harness(await tempRuntime(), settings({correctionsOnly:true}), nothing);
  const ext = reviewExtension({ background:false });
  await ext.afterTurn!(h.ctx, summary({toolCount:5,index:5}));
  assert.equal(h.spawned.length, 0);
  await ext.afterTurn!(h.ctx, summary({userText:'错了，应该用其他文件'}));
  assert.equal(h.spawned.length, 1);
});

test('manual review cannot write during a read turn or enter a MausBot room', async () => {
  const runtime = await tempRuntime();
  for (const origin of ['user','assistant:maus-room:fixture']) {
    const h = harness(runtime, settings(), nothing, origin);
    const turn = summary();
    turn.turn.access = origin === 'user' ? 'read' : 'edit';
    const review = await runReview(h.ctx,turn);
    assert.equal(review.outcome,origin === 'user' ? 'skipped:read-only' : 'skipped:origin');
    assert.equal(h.spawned.length,0);
  }
});

test('conflicting receipts, missing timing and blockers create only a local review proposal',async()=>{
  const h = harness(await tempRuntime(),settings(),async()=>{throw Error('review must not write')});
  for (const example of ['blocked','timing','conflict']) {
    const input=summary();
    if (example==='timing') input.assistantText='单次耗时就是下界。';
    if (example==='blocked') input.turn.assessment={blocked:2,reasons:['等待授权'],verification:'unverified',delivered:true};
    if (example==='conflict') input.turn.verification={state:'failed',checks:[]};
    const result=await runReview(h.ctx,input);
    assert.equal(result.outcome,'suggested');
    assert.match(result.changes.proposal!,/待复核/);
    assert.equal(result.changes.skills.length,0);
    assert.equal(h.spawned.length,0);
  }
});

test('legacy risky learning receipts disable only the associated skill until explicit review',async()=>{
  const {openChatStore}=await import('../../src/chat/store.ts');
  const {learningRuns,emptyChanges}=await import('../../src/chat/learning.ts');
  const {holdUnverifiedReviews}=await import('../../src/chat/review.ts');
  const {skillSettings}=await import('../../src/chat/skill-settings.ts');
  const {routeSkills,indexView}=await import('../../src/chat/skill-router.ts');
  const {listSkills}=await import('../../src/chat/skills.ts');
  const runtime=await tempRuntime();
  const store=openChatStore(runtime);
  try{
    const manage=skillSettings(runtime,store,()=>[]);
    const name='time-probe';
    const content='---\nname: time-probe\ndescription: 检查并发耗时\ntriggers: 并发耗时\n---\n原始技能正文';
    await manage('skills/create',{name,content});
    const turn=summary().turn;
    turn.blocks.push({kind:'text',id:'answer',text:'耗时是不可突破的下界'});
    const stamp=new Date().toISOString();
    store.saveConversation({id:turn.conversationId,updatedAt:stamp,createdAt:stamp,project:runtime,title:'test',
      modelId:null,origin:'user',mode:'chat',thinking:'medium',permission:'ask',pinned:false,archived:false,unread:false,lastStatus:'idle'});
    store.saveTurn({...turn,startedAt:new Date().toISOString()});
    const runs=learningRuns(store.db);
    const receipt=runs.start({conversationId:turn.conversationId,turnId:turn.id,reason:'tools',modelId:null});
    runs.finish(receipt.id,{outcome:'applied',changes:{...emptyChanges(),skills:[{name,action:'create'}]}});
    assert.ok(listSkills(runtime).some(s=>s.name===name));
    await holdUnverifiedReviews(runtime,store);
    assert.equal(listSkills(runtime).some(s=>s.name===name),false);
    assert.equal(routeSkills(runtime,'并发耗时').selected.some(s=>s.name===name),false);
    assert.doesNotMatch(indexView(runtime,128000).text,/time-probe/);
    assert.match((await manage('skills/view',{name}) as {content:string}).content,/原始技能正文/);
    await manage('skills/update',{name,enabled:true});
    await holdUnverifiedReviews(runtime,store);
    assert.ok(listSkills(runtime).some(s=>s.name===name));
    assert.equal(runs.get(receipt.id)?.outcome,'applied');
  }finally{store.db.close();}
});

test('ordinary open checklist can produce a correction without any write tools',async()=>{
  const h=harness(await tempRuntime(),settings(),async options=>{
    assert.deepEqual(options.tools,[]);
    assert.ok(options.customTools?.every(tool=>tool.name==='skill_view'));
    return {text:'建议：复核原始回执。',status:'completed',usage:null,modelId:'m',blocks:[]};
  });
  const input=summary();
  input.turn.blocks.push({kind:'notice',id:'notice:requirements',text:'有待核验的交付'});
  const result=await runReview(h.ctx,input);
  assert.equal(result.outcome,'suggested');
  assert.equal(result.changes.skills.length,0);
  assert.match(result.changes.proposal!,/复核原始回执/);
});
