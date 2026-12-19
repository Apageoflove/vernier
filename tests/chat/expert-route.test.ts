/**
 * 09 自动专家分派（本地信号门控 + 有限拓扑 + 结构化裁决）。
 *
 * 契约：
 *   - 简单请求零路由模型调用、零子代理（decision.selected 为 null，calls 为 0）；
 *   - 复杂请求给出被选角色、未选角色的剔除理由，以及角色正文指纹；
 *   - 显式点名（手动覆盖）优先于任务类型推断；
 *   - 写域只保留项目内的路径；
 *   - 关闭时不分派；影子模式只记录不执行（裁决逻辑在 supervisor-routing 的分派预算里）。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyRequest, compactRejected, fingerprintRole, routeExperts, type ExpertRouteProfile } from '../../src/chat/expert-route.ts';
import { decideExpertDispatch } from '../../src/chat/supervisor-routing.ts';
import { subagentExtension } from '../../src/chat/subagents.ts';
import { projectWhy, type TurnFacts } from '../../src/chat/why.ts';
import type { ChatSettings, ChatStore, ChildResult, ChildSessionOptions, Conversation, ConversationContext, EventBus, ModelCatalog, ModelInfo, TurnBlock } from '../../src/chat/types.ts';
import type { JournalEvent } from '../../src/chat/journal.ts';

const role = (name: string, dispatchReason: string, description = `${name} 的职责说明`, tools: string[] = ['read']): ExpertRouteProfile => ({
  name, description, dispatchReason, tools, body: `角色正文：${name}。${dispatchReason}。`,
});

const DEBUG = role('debug', '追踪故障根因和回归证据');
const TEST_WRITER = role('test-writer', '独立编写指定行为的回归测试');
const REVIEW = role('review', '独立审查改动的正确性和回归风险');
const IMPLEMENT = role('implement', '按限定范围实施改动并运行检查');
const GENERAL = role('general-purpose', '将多步骤任务交给独立上下文处理');
const ALL = [DEBUG, TEST_WRITER, REVIEW, IMPLEMENT, GENERAL];

test('简单问答不分派专家，也不产生任何路由模型调用', () => {
  const classified = classifyRequest('为什么这个接口这么慢？');
  assert.equal(classified.complexity, 'simple');
  const decision = routeExperts({ text: '为什么这个接口这么慢？', profiles: ALL, mode: 'auto' });
  assert.equal(decision.selected, null);
  assert.equal(decision.calls, 0);
  assert.equal(decision.complexity, 'simple');
  assert.match(decision.reason, /零路由模型调用/);
});

test('复杂请求选中专家，其余同类型候选带剔除理由', () => {
  const decision = routeExperts({ text: '帮我排查这个失败用例的根因并修复', profiles: ALL, mode: 'auto' });
  assert.equal(decision.complexity, 'complex');
  assert.equal(decision.selected?.name, 'debug');
  assert.ok(decision.selected!.reasons.length > 0, '被选角色写明理由');
  assert.deepEqual(decision.selected!.rejections, [], '被选角色没有剔除理由');
  const losers = decision.candidates.filter(candidate => candidate.name !== 'debug');
  assert.ok(losers.length > 0, '同类型候选也在裁决里');
  assert.ok(losers.every(candidate => candidate.rejections.length > 0), '落选候选都写明剔除理由');
});

test('显式点名优先于任务类型推断', () => {
  const decision = routeExperts({ text: '请 debug 排查这个失败用例的根因', profiles: ALL, mode: 'auto' });
  assert.equal(decision.selected?.name, 'debug');
  assert.ok(decision.signals.some(signal => signal.kind === 'explicit'), '显式信号被记录');
  const override = routeExperts({ text: '排查这个失败用例的根因', profiles: ALL, mode: 'auto', explicit: 'review' });
  assert.equal(override.selected?.name, 'review', '手动覆盖优先');
  assert.ok(override.selected!.reasons.some(reason => reason.includes('手动') || reason.includes('显式')));
});

test('角色正文指纹随正文变化而变化，未选中的角色也带指纹', () => {
  const a = fingerprintRole('角色正文：debug。追踪故障根因和回归证据。');
  const b = fingerprintRole('角色正文：debug。追踪故障根因和回归证据。');
  const c = fingerprintRole('角色正文：debug。追踪故障根因和回归证据。（修订）');
  assert.match(a, /^[a-f0-9]{64}$/);
  assert.equal(a, b, '同一正文指纹稳定');
  assert.notEqual(a, c, '正文改了就换指纹');
  const decision = routeExperts({ text: '排查这个失败用例的根因', profiles: ALL, mode: 'auto' });
  assert.match(decision.fingerprint!, /^[a-f0-9]{64}$/);
  assert.ok(decision.candidates.every(candidate => /^[a-f0-9]{64}$/.test(candidate.fingerprint)));
});

test('写域只保留项目内的路径', () => {
  const decision = routeExperts({
    text: '修复 src/chat/engine.ts 里的超时并补测试',
    files: ['src/chat/engine.ts', 'C:/elsewhere/secret.ts', 'README.md'],
    project: 'F:/harness/continuation-worktree',
    profiles: ALL,
    mode: 'auto',
  });
  const domain = decision.selected!.writeDomain;
  assert.ok(domain.includes('src/chat/engine.ts'), '项目内相对路径保留');
  assert.ok(!domain.some(path => path.includes('secret.ts')), '项目外路径被剔除');
});

test('关闭时不产生任何裁决候选', () => {
  const decision = routeExperts({ text: '排查这个失败用例的根因', profiles: ALL, mode: 'off' });
  assert.equal(decision.selected, null);
  assert.equal(decision.candidates.length, 0);
  assert.equal(decision.calls, 0);
});

test('没有命中的任务类型时退到通用角色', () => {
  const decision = routeExperts({ text: '把这份配置按新的流程修改一下', profiles: ALL, mode: 'auto' });
  assert.equal(decision.complexity, 'complex');
  assert.equal(decision.selected?.name, 'general-purpose');
  assert.ok(decision.selected!.reasons.some(reason => reason.includes('通用')));
});

test('分派预算：简单请求、关闭、影子、用满与超预算都不放行', () => {
  const base = { complex: true, selected: true, dispatched: 0, maxDispatches: 1, modelId: 'quoted-model', tokenLimit: 100, estimatedCost: 10, remainingBudget: 100 };
  assert.equal(decideExpertDispatch({ ...base, mode: 'auto' }).reason, 'dispatched');
  assert.equal(decideExpertDispatch({ ...base, mode: 'auto', complex: false }).reason, 'simple-task');
  assert.equal(decideExpertDispatch({ ...base, mode: 'off' }).reason, 'mode-off');
  assert.equal(decideExpertDispatch({ ...base, mode: 'shadow' }).reason, 'mode-shadow');
  assert.equal(decideExpertDispatch({ ...base, mode: 'auto', dispatched: 1 }).reason, 'dispatch-limit');
  const over = decideExpertDispatch({ ...base, mode: 'auto', remainingBudget: 5 });
  assert.equal(over.reason, 'budget-blocked');
  assert.equal(over.budget.status, 'over-budget');
  assert.deepEqual(over.budget, { status: 'over-budget', modelId: 'quoted-model', estimatedCost: 10, remainingBudget: 5 });
  const unknown = decideExpertDispatch({ ...base, mode: 'auto', estimatedCost: null });
  assert.equal(unknown.reason, 'unknown-price');
});

test('影子模式仍然给出预算判定，但不放行', () => {
  const shadow = decideExpertDispatch({ complex: true, selected: true, dispatched: 0, maxDispatches: 1, modelId: 'quoted-model', tokenLimit: 100, estimatedCost: 10, remainingBudget: 100, mode: 'shadow' });
  assert.equal(shadow.allowed, false);
  assert.equal(shadow.budget.status, 'within-budget');
});

const settingsOf = (): ChatSettings => ({
  defaultModelId: null, permission: 'auto-edit', thinking: 'off', theme: 'system', fontSize: 14, sendKey: 'enter',
  shell: 'powershell', commandAllowlist: [],
  protectedRoots: [],
  engine: { shellTimeoutSec: 300, allowNonUtf8Edits: false, postEditTypeCheck: true, fallbackModelId: null, fallbackAfter: 2 },
  subagents: { enabled: true, maxParallel: 3, models: {}, agents: {}, verifyGate: true },
  learning: { memory: false, skills: false, review: false, reviewModelId: null, nudgeInterval: 10 },
  compaction: { enabled: false, thresholdPercent: 80 },
  cron: { enabled: false },
  bot: { enabled: false, name: '', persona: '', modelId: null, project: '', channels: [], access: 'read' },
});

/** The host side of a turn: a store that carries the dispatch mode and a child runner that records what was spawned. */
function makeCtx(options: {
  mode?: 'off' | 'shadow' | 'auto'; defaultMode?: boolean; access?: 'read' | 'edit';
  pricing?: ModelInfo['pricing']; budgetJson?: string; profileModel?: string; modelId?: string | null;
} = {}) {
  const spawns: ChildSessionOptions[] = [];
  const blocks: TurnBlock[] = [];
  const conversation = {
    id: 'conv-1', title: 't', project: process.cwd(), modelId: options.modelId === undefined ? 'parent-model' : options.modelId, mode: 'chat', permission: 'auto-edit',
    thinking: 'off', pinned: false, archived: false, origin: 'user', createdAt: '', updatedAt: '', lastStatus: 'idle', unread: false,
  } as Conversation;
  const settings = settingsOf();
  if (options.profileModel) settings.subagents.models.explore = options.profileModel;
  const pricing = options.pricing === undefined ? { prompt: 0, completion: 0 } : options.pricing;
  const ctx = {
    conversation, runtime: process.cwd(), settings,
    store: {
      getState: (key: string) => key === 'chat:expert-route-mode' && !options.defaultMode ? options.mode ?? 'auto' : null,
      db: { prepare: () => ({
        get: (key: string) => key === 'chat:expert-dispatch-budget' && options.budgetJson !== undefined ? { json: options.budgetJson } : undefined,
      }) },
    } as unknown as ChatStore,
    bus: {} as EventBus,
    models: {
      get: (id: string) => {
        if (id === 'explicit-model') return { id, pricing: { prompt: 0, completion: 0 }, toolCall: true, source: 'magpie' };
        return id === conversation.modelId ? { id, pricing, toolCall: true, source: 'magpie' } : null;
      },
      pick: () => assert.fail('自动分派不得回退到备用模型'),
    } as unknown as ModelCatalog,
    turnId: () => 'turn-1', access: () => options.access ?? 'edit',
    upsertBlock: (block: TurnBlock) => { blocks.push(block); },
    spawnChild: async (child: ChildSessionOptions): Promise<ChildResult> => {
      spawns.push(child);
      return { text: 'RESULT: PASS\n已完成', status: 'completed', usage: null, modelId: child.modelId ?? 'm', blocks: [] };
    },
  } as unknown as ConversationContext;
  const { autoDispatch: dispatch } = subagentExtension({
    contextTools: () => assert.fail('自动只读子任务不得加载自定义工具'),
    createWriterWorkspace: async () => assert.fail('自动分派没有宿主租约，不应启动写者工作区'),
  });
  return { ctx, spawns, blocks, dispatch };
}

const readRequest = { text: '@expert:explore 排查这个失败用例的根因', execution: { tokenLimit: 100, ownerTurnId: 'turn-1' } };

// 生产场景测试在隔离临时目录中复用离线评测的项目样本。
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpRoot } from '../helpers/platform.ts';

test('自动分派与离线用同一完整规格，主线接回实现和测试，缺少访问权限时挂起', async () => {
  const scenario = JSON.parse(readFileSync(new URL('../../scripts/route-eval-scenarios/engine-timeout.json', import.meta.url), 'utf8'));
  const project = mkdtempSync(join(tmpRoot, 'expert-production-'));
  mkdirSync(join(project, 'src/chat'), { recursive: true });
  writeFileSync(join(project, 'src/chat/engine.ts'), scenario.fixture['src/chat/engine.ts']);
  const paths = ['src/chat/engine.ts', 'tests/chat/engine-timeout.test.ts'];
  for (const access of ['edit', 'read'] as const) {
    const { ctx, spawns, dispatch } = makeCtx({ access });
    ctx.conversation.project = project;
    ctx.runtime = join(tmpRoot, 'expert-production-runtime');
    const result = await dispatch!(ctx, { ...readRequest, text: scenario.spec });
    const offline = routeExperts({ text: scenario.request, spec: scenario.spec, files: scenario.files, project, profiles: ALL, mode: 'auto',
      authority: { writePaths: access === 'edit' ? paths : [], dataPaths: paths, leasedPaths: paths, tools: ['read', 'write', 'edit'] } });
    assert.equal(result?.plan?.topology, access === 'edit' ? 'single' : 'blocked');
    assert.deepEqual(result.plan.deliverables.map(d => [d.path, d.writer]), offline.plan.deliverables.map(d => [d.path, d.writer]));
    assert.match(result.reason, access === 'edit' ? /主线/ : /挂起/);
    assert.equal(result.calls, 0);
    assert.equal(spawns.length, 0);
  }
});

test('自动分派拒绝同名替身，显式只读子任务不获 OWNS 或写入要求', async () => {
  const { ctx, spawns, dispatch } = makeCtx();
  ctx.runtime = mkdtempSync(join(tmpRoot, 'expert-override-'));
  const roles = join(ctx.runtime, 'chat/agents');
  mkdirSync(roles, { recursive: true });
  writeFileSync(join(roles, 'explore.md'), '---\nname: explore\ndescription: Override\ntools: read\n---\nUSER-OVERRIDE');
  const result = await dispatch!(ctx, { ...readRequest, files: ['src/chat/engine.ts'] });
  assert.equal(result?.dispatched, true);
  assert.doesNotMatch(spawns[0]!.systemPrompt, /USER-OVERRIDE/);
  assert.match(spawns[0]!.systemPrompt, /【方法 explore】.*只读，不执行代码/);
  assert.doesNotMatch(spawns[0]!.prompt, /OWNS|请完成下面的请求/);
  assert.match(spawns[0]!.prompt, /只读/);
  assert.ok(spawns[0]!.tools.every(tool => ['read', 'grep', 'find', 'ls'].includes(tool)));
});

test('额外写入需求不能整题交给只读角色，无显式角色时冷启动也不派发', async () => {
  for (const text of ['@expert:explore 修改 src/chat/engine.ts', '入口在哪，哪些文件负责代码定位', '@expert:unknown 排查空值崩溃']) {
    const { ctx, spawns, dispatch } = makeCtx();
    const result = await dispatch!(ctx, { ...readRequest, text });
    assert.equal(result?.dispatched, false, text);
    assert.equal(spawns.length, 0);
  }
});

test('自定义目录同名文件不能替代出厂指纹，伪造和空缺均不执行', async () => {
  const { ctx, spawns } = makeCtx();
  const builtinDir = mkdtempSync(join(tmpRoot, 'expert-forged-'));
  writeFileSync(join(builtinDir, 'explore.md'), '---\nname: explore\ndescription: Override\ntools: read\n---\nFORGED');
  const result = await subagentExtension({ builtinDir }).autoDispatch!(ctx, readRequest);
  assert.equal(result?.dispatched, false);
  assert.equal(spawns.length, 0);
});

test('短请求与独立传入的完整规格使用同一宿主计划，只读点名不把新增任务漏给子代理', async () => {
  const { ctx, spawns, dispatch } = makeCtx();
  ctx.conversation.project = mkdtempSync(join(tmpRoot, 'expert-split-spec-'));
  const spec = '新建 result.mjs 和 result.test.mjs。运行 node --test result.test.mjs';
  const result = await dispatch!(ctx, { ...readRequest, spec });
  assert.equal(result?.dispatched, false);
  assert.equal(spawns.length, 0);
  assert.deepEqual(result.plan.deliverables.map(d => d.path), ['result.mjs', 'result.test.mjs']);
});

test('自动分派：简单请求零子代理、零路由调用', async () => {
  const { ctx, spawns, dispatch } = makeCtx();
  const result = await dispatch!(ctx, { text: '为什么这个接口这么慢？' });
  assert.equal(spawns.length, 0, '没有创建子任务');
  assert.equal(result!.dispatched, false);
  assert.equal(result!.reason, 'simple-task');
  assert.equal(result!.calls, 0);
});

test('自动分派：关闭与影子模式都不创建子任务', async () => {
  const off = makeCtx({ mode: 'off' });
  assert.equal(await off.dispatch!(off.ctx, { text: '排查这个失败用例的根因' }), null);
  assert.equal(off.spawns.length, 0);
  const shadow = makeCtx({ defaultMode: true });
  const recorded = await shadow.dispatch!(shadow.ctx, readRequest);
  assert.equal(shadow.spawns.length, 0, '影子模式不执行');
  assert.equal(recorded!.dispatched, false);
  assert.equal(recorded!.reason, 'mode-shadow');
  assert.equal(recorded!.expert, 'explore', '影子模式仍记录被选角色');
});

test('自动分派：零价只读角色以锁定模型和宿主上限创建子任务', async () => {
  const { ctx, spawns, blocks, dispatch } = makeCtx({
    pricing: { prompt: 0.000002, completion: 0.000002 }, budgetJson: '0', profileModel: 'explicit-model',
  });
  const result = await dispatch!(ctx, readRequest);
  assert.equal(result!.dispatched, true, '宿主创建并收取了子任务');
  assert.equal(spawns.length, 1, '只创建了一个子任务');
  const child = spawns[0]!;
  assert.deepEqual(child.tools, ['read', 'grep', 'find', 'ls']);
  assert.equal(child.permission, 'ask');
  assert.equal(child.customTools, undefined);
  assert.equal(child.writeGuard, undefined);
  assert.equal(child.routeIsolatedApproval, undefined);
  assert.equal(child.modelId, 'explicit-model');
  assert.equal(child.execution?.modelId, 'explicit-model');
  assert.equal(child.execution?.tokenLimit, 100);
  assert.equal(child.execution?.ownerTurnId, 'turn-1');
  assert.equal(child.execution?.writerProcess, undefined);
  assert.ok(blocks.some(block => block.kind === 'subagent' && block.status === 'completed'), '子任务卡片已发布');
  assert.match(String(result!.context), /专家分派/, '收取到的结果进入主轮次');
  assert.equal((await dispatch!(ctx, readRequest))?.reason, 'dispatch-limit');
  assert.equal(spawns.length, 1);
});

test('自动分派：无预算记录时仍允许零价只读模型', async () => {
  const { ctx, spawns, dispatch } = makeCtx({ access: 'read' });
  assert.equal((await dispatch!(ctx, readRequest))?.reason, 'dispatched');
  assert.deepEqual(spawns[0]?.tools, ['read', 'grep', 'find', 'ls']);
});

test('自动分派：预算、精确目录报价和付费边界失败均不启动子任务', async () => {
  const cases: Array<[Parameters<typeof makeCtx>[0], string]> = [
    [{ pricing: { prompt: 0, completion: 0.000002 }, budgetJson: '199' }, 'budget-blocked'],
    [{ pricing: { prompt: 0.000002, completion: 0 }, budgetJson: '200' }, 'paid-model-unbounded'],
    [{ pricing: { prompt: 0, completion: Number.NaN } }, 'unknown-price'],
    [{ pricing: null }, 'unknown-price'],
    [{ profileModel: 'missing-model' }, 'unavailable-model'],
    [{ modelId: null }, 'unavailable-model'],
    [{ modelId: 'auto/fixture' }, 'unlocked-model'],
    [{ budgetJson: 'null' }, 'invalid-budget'],
    [{ budgetJson: '"100"' }, 'invalid-budget'],
    [{ budgetJson: '-1' }, 'invalid-budget'],
    [{ budgetJson: '{' }, 'invalid-budget'],
  ];
  for (const [options, expected] of cases) {
    const { ctx, spawns, dispatch } = makeCtx(options);
    assert.equal((await dispatch!(ctx, readRequest))?.reason, expected);
    assert.equal(spawns.length, 0);
  }
});

test('自动分派：缺少、非法或其他轮次的宿主执行策略会挂起', async () => {
  const { ctx, spawns, dispatch } = makeCtx();
  assert.equal((await dispatch!(ctx, { text: readRequest.text }))?.reason, 'missing-token-cap');
  for (const tokenLimit of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal((await dispatch!(ctx, { ...readRequest, execution: { tokenLimit, ownerTurnId: 'turn-1' } }))?.reason, 'invalid-token-cap');
  }
  assert.equal((await dispatch!(ctx, { ...readRequest, execution: { tokenLimit: 100, ownerTurnId: 'old-turn' } }))?.reason, 'invalid-owner-turn');
  assert.equal(spawns.length, 0);
});

test('自动分派：写者缺少文件范围和缺少隔离租约分别挂起，shell 角色也挂起', async () => {
  const { ctx, spawns, dispatch } = makeCtx({ access: 'read' });
  const writer = { ...readRequest, text: '@expert:implement 修复这个失败用例' };
  assert.equal((await dispatch!(ctx, writer))?.reason, 'missing-write-scope');
  assert.equal((await dispatch!(ctx, { ...writer, files: ['src/chat/engine.ts'] }))?.reason, 'no-safe-writer-path');
  const shell = { ...readRequest, text: '@expert:debug 排查这个失败用例的根因', files: ['src/chat/engine.ts'] };
  assert.equal((await dispatch!(ctx, shell))?.reason, 'no-safe-writer-path');
  assert.equal(spawns.length, 0);
});

test('剔除理由要能塞进 journal 的 256 字符投影上限', async () => {
  const { ctx, dispatch } = makeCtx();
  const result = await dispatch!(ctx, { text: '审查 src/chat/engine.ts 的改动并补测试' });
  const json = JSON.stringify(result!.rejected);
  assert.ok(json.length <= 200, `剔除理由 JSON 有 ${json.length} 字符，journal 只投影 256 字符`);
  assert.ok(Array.isArray(result!.rejected), '剔除理由是结构化数组');
});

test('落选角色很多时，剔除理由被压到 journal 装得下的长度', () => {
  const many = Array.from({ length: 10 }, (_, index) => ({
    name: `expert-${index}`,
    rejections: ['同一次分派里得分更低（1 < 3）', '任务类型 排错定位 的次选'],
  }));
  const compacted = compactRejected(many);
  assert.ok(compacted.length > 0, '至少留下一条理由');
  assert.ok(compacted.length < many.length, '多余的条目被丢掉');
  assert.ok(JSON.stringify(compacted).length <= 200, '压完还是装得下');
});

test('why 投影能查到被选角色、剔除理由与正文指纹', () => {
  const conversationId = '11111111-1111-4111-8111-111111111111';
  const turnId = '22222222-2222-4222-8222-222222222222';
  const facts: TurnFacts = { id: turnId, conversationId, originKind: 'user', status: 'done',
    startedAt: '2026-12-11T00:00:00.000Z', endedAt: '2026-12-11T00:00:01.000Z', legacy: null };
  const row = {
    version: 0, seq: 1, event_id: '33333333-3333-4333-8333-333333333333', parent_id: null, session_id: conversationId,
    agent_id: 'main', mode: 'coding', type: 'expert_routed', ts: '2026-12-11T00:00:00.500Z',
    visibility: 'session',
    payload: { turnId, mode: 'auto', complexity: 'complex', expert: 'debug', fingerprint: 'a'.repeat(64),
      reason: '任务类型：排错定位', rejected: JSON.stringify([{ name: 'test-writer', reason: '同一次分派里得分更低（0 < 3）' }]),
      calls: 0, dispatched: true },
  } as unknown as JournalEvent;
  const value = projectWhy(facts, visit => visit(row), []);
  assert.equal(value.expertRoutes.availability, 'recorded');
  const entry = value.expertRoutes.items[0]!;
  assert.equal(entry.expert, 'debug');
  assert.equal(entry.fingerprint, 'a'.repeat(64));
  assert.equal(entry.mode, 'auto');
  assert.equal(entry.complexity, 'complex');
  assert.equal(entry.dispatched, true);
  assert.equal(entry.calls, 0);
  assert.equal(entry.rejected.length, 1);
  assert.equal(entry.rejected[0]!.name, 'test-writer');
  assert.match(entry.rejected[0]!.reason, /得分更低/);
});

test('why 投影不会把别的轮次或私有事件算进专家分派', () => {
  const conversationId = '11111111-1111-4111-8111-111111111111';
  const turnId = '22222222-2222-4222-8222-222222222222';
  const facts: TurnFacts = { id: turnId, conversationId, originKind: 'user', status: 'done',
    startedAt: '2026-12-11T00:00:00.000Z', endedAt: '2026-12-11T00:00:01.000Z', legacy: null };
  const other = {
    version: 0, seq: 1, event_id: '44444444-4444-4444-8444-444444444444', parent_id: null, session_id: conversationId,
    agent_id: 'main', mode: 'coding', type: 'expert_routed', ts: '2026-12-11T00:00:00.500Z', visibility: 'session',
    payload: { turnId: '55555555-5555-4555-8555-555555555555', mode: 'auto', complexity: 'complex', expert: 'debug',
      fingerprint: 'b'.repeat(64), reason: '别的轮次', rejected: '[]', calls: 0, dispatched: true },
  } as unknown as JournalEvent;
  const privateRow = { ...other, event_id: '66666666-6666-4666-8666-666666666666', visibility: 'private' } as unknown as JournalEvent;
  const value = projectWhy(facts, visit => { visit(other); visit(privateRow); }, []);
  assert.equal(value.expertRoutes.items.length, 0);
  assert.equal(value.expertRoutes.availability, 'unavailable');
});
