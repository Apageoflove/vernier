/** Verify the original two-project request against both cold-start and explicitly named routing. */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { subagentExtension } from '../../src/chat/subagents.ts';
import type { ChildSessionOptions, ConversationContext, TurnBlock } from '../../src/chat/types.ts';
import { dualProject } from '../helpers/dual-project.ts';

const original = '依赖入口在哪？按 contract.txt 完成 double.mjs 和 double.test.mjs 并运行。';

for (const scenario of ['cold', 'named'] as const) {
  test('dual project ' + scenario + ' keeps the main writer and the other pending approval independent', async t => {
    const f = await dualProject(t, scenario);
    const [alpha, beta] = await f.start();
    const pending = () => f.current(alpha).blocks.filter(block => block.kind === 'approval')
      .find(block => block.decision === 'pending')?.approvalId;
    await f.wait(() => !!pending());
    const approval = pending();
    assert.ok(approval);
    const named = scenario === 'named';
    const request = (named ? '@expert:explore\n' : '') + original;
    assert.deepEqual(Buffer.from(f.current(beta).userText), Buffer.from(request));
    f.resumeB();
    await f.wait(() => f.current(beta).status !== 'running');
    const turn = f.current(beta);
    const why = f.why(beta);
    assert.equal(why.expertRoutes.items.length, 1);
    const [route] = why.expertRoutes.items;
    assert.ok(route);
    assert.equal(route.calls, 0);
    assert.equal(route.dispatched, named);
    if (!named) assert.match(route.reason ?? '', /样本不足/);
    assert.equal(turn.blocks.filter(b => b.kind === 'subagent').length, Number(named));
    if (named) {
      const child = turn.blocks.find(b => b.kind === 'subagent');
      assert.ok(child?.delegation);
      assert.equal(child.agentType, 'explore');
      assert.equal(child.status, 'completed');
      assert.equal(child.delegation.writer, false);
      assert.deepEqual(child.delegation.files, ['contract.txt', 'double.mjs', 'double.test.mjs']);
      const reads = child.childTurns.filter(b => b.kind === 'tool');
      assert.deepEqual(reads.map(b => [b.name, b.status]), [['read', 'done']]);
      assert.match(reads[0]!.result, /DOUBLE-SPEC/);
    }
    const steps = why.usage.steps.items;
    assert.equal(steps.filter(s => s.stage === 'child').length, named ? 2 : 0);
    assert.equal(steps.filter(s => s.stage === 'main').length, named ? 5 : 6);
    const tools = turn.blocks.filter(b => b.kind === 'tool');
    if (!named) {
      assert.equal(tools[0]?.name, 'read');
      assert.match(tools[0]?.result ?? '', /DOUBLE-SPEC/);
    }
    assert.deepEqual(tools.filter(b => b.name === 'write').map(b => b.args), ['double.mjs', 'double.test.mjs']
      .map(path => ({ path, content: readFileSync(join(f.b.project, path), 'utf8') })));
    assert.match(readFileSync(join(f.b.project, 'double.mjs'), 'utf8'), /value \* 2/);
    assert.match(readFileSync(join(f.b.project, 'double.test.mjs'), 'utf8'), /double\(7\), 14/);
    const checks = tools.filter(b => b.name === f.chat.settings.get().shell);
    assert.equal(checks.length, 1);
    assert.match(checks[0]!.result, /^ok 1 - double seven$/m);
    assert.match(checks[0]!.result, /^# pass 1$/m);
    assert.match(checks[0]!.result, /^# fail 0$/m);
    assert.ok(tools.every(b => b.status === 'done'));
    assert.equal(turn.status, 'done');
    assert.equal(pending(), approval);
    assert.equal(existsSync(join(f.a.project, 'boundary.test.mjs')), false);
    await f.chat.engine.abort(f.a.id);
  });
}

/** Capture actual briefs after the production router has applied its permission and model gates. */
function captureDispatch(f: Awaited<ReturnType<typeof dualProject>>) {
  const context = f.chat.engine.extensionContext?.(f.b.id);
  assert.ok(context);
  const children: ChildSessionOptions[] = [];
  const cards: TurnBlock[] = [];
  const ctx: ConversationContext = {
    ...context, turnId: () => 'owner', upsertBlock: block => cards.push(block),
    async spawnChild(child) {
      assert.ok(child.modelId);
      children.push(child);
      return { status: 'completed', modelId: child.modelId, text: 'RESULT: PASS', blocks: [], usage: null };
    },
  };
  const execution = { tokenLimit: 8192, ownerTurnId: 'owner' };
  return { ctx, execution, children, cards };
}

test('read-only references are checked host paths, never a child write domain or implicit dispatch license', async t => {
  const f = await dualProject(t);
  const { ctx, execution, children, cards } = captureDispatch(f);
  const router = subagentExtension();
  const files = ['../alpha/clamp.mjs', join(f.a.project, 'clamp.mjs'), 'NUL.txt', 'contract.txt:alternate', './contract.txt'];
  for (const text of [original, '@expert:explore 新建 result.mjs 并运行测试。', '@expert:explore 完成 result.mjs 文件并运行。']) {
    const hold = await subagentExtension().autoDispatch(ctx, { text, execution, files });
    assert.equal(hold?.dispatched, false, text);
    assert.equal(hold?.calls, 0);
    assert.equal(children.length, 0);
  }
  const text = '@expert:explore\n' + original;
  const decision = await router.autoDispatch(ctx, { text, execution, files });
  assert.equal(decision?.dispatched, true);
  assert.equal(children.length, 1);
  const [child] = children;
  assert.ok(child);
  assert.equal(child.permission, 'ask');
  assert.deepEqual(child.tools, ['read', 'grep', 'find', 'ls']);
  assert.equal(child.writeGuard, undefined);
  assert.equal(child.execution?.writerProcess, undefined);
  assert.equal(child.execution?.ownerTurnId, execution.ownerTurnId);
  assert.equal(child.execution?.tokenLimit, execution.tokenLimit);
  assert.match(child.prompt, /依赖入口在哪？/);
  assert.match(child.prompt, /INPUTS.*\n- contract\.txt/);
  assert.doesNotMatch(child.prompt, /OWNS|完成 double|并运行|double\.mjs|double\.test\.mjs|clamp\.mjs|alternate|NUL\.txt/);
  const card = cards.find(b => b.kind === 'subagent');
  assert.ok(card?.delegation);
  assert.equal(card.delegation.writer, false);
  assert.deepEqual(card.delegation.files, ['contract.txt', 'double.mjs', 'double.test.mjs']);
  assert.equal((await router.autoDispatch(ctx, { text, execution, files }))?.reason, 'dispatch-limit');
  assert.equal(children.length, 1);
});

test('existing outputs cannot move the implementation after a question into the child task', async t => {
  const f = await dualProject(t, 'cold');
  const [, beta] = await f.start();
  f.resumeB();
  await f.wait(() => f.current(beta).status !== 'running');
  assert.equal(f.current(beta).status, 'done');
  for (const path of ['double.mjs', 'double.test.mjs']) assert.ok(existsSync(join(f.b.project, path)));
  const { ctx, execution, children, cards } = captureDispatch(f);
  const text = '@expert:explore\n' + original;
  const result = await subagentExtension().autoDispatch(ctx, { text, execution });
  assert.equal(result?.dispatched, true);
  assert.equal(children.length, 1);
  const [child] = children;
  assert.ok(child);
  assert.match(child.prompt, /依赖入口在哪？\n\nINPUTS.*\n- contract\.txt/);
  assert.doesNotMatch(child.prompt, /OWNS|按 contract|完成 double|并运行/);
  const card = cards.find(b => b.kind === 'subagent');
  assert.ok(card?.delegation);
  assert.equal(card.delegation.writer, false);
  assert.deepEqual(card.delegation.files, ['contract.txt', 'double.mjs', 'double.test.mjs']);
  await f.chat.engine.abort(f.a.id);
});

test('a question about completed work remains a valid read-only request', async t => {
  const { ctx, execution, children } = captureDispatch(await dualProject(t));
  const text = '@expert:explore 排查依赖入口的 contract.txt 已经完成了什么？';
  assert.equal((await subagentExtension().autoDispatch(ctx, { text, execution }))?.dispatched, true);
  assert.match(children[0]!.prompt, /完成了什么？/);
});
