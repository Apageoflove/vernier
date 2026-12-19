/** Exercise strict-mode controller decisions with a scripted host. */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { test } from 'node:test';
import { WorkbenchController, workbenchActions } from '../../src/workbench/controller.ts';
import { tmpRoot } from '../helpers/platform.ts';

type Reply = (args: Record<string, unknown>, context?: { question?: string; signal?: AbortSignal }) => unknown;

/** Build a controller whose host replies come from per-command handlers. */
function board(handlers: Record<string, Reply>, options?: { parallel?: boolean }) {
  const root = mkdtempSync(`${tmpRoot}/harness-strict-`);
  const calls: Array<{ action: string; args: Record<string, unknown>; question?: string }> = [];
  const controller = new WorkbenchController(root, async (action, args, context) => {
    calls.push({ action, args, question: context?.question });
    const handler = handlers[action];
    if (handler) return handler(args, context);
    if (action === 'new') return { scope: [root, ...(args.files as string[]).map((file) => root + '\\' + file)], regression: args.cases };
    if (action === 'kickoff-show') return { spec: '规格', specHash: 'a'.repeat(64) };
    if (action === 'status') return { version: 1 };
    if (action === 'receipt') return { status: 'finished', changed: false, recordedStatus: 'finished', checks: [] };
    return {};
  }, options);
  return { root, calls, controller };
}

async function settle(controller: WorkbenchController, id: string) {
  for (let n = 0; n < 200 && controller.detail(id).stage === 'running'; n++) await new Promise((resolve) => setTimeout(resolve, 10));
  return controller.detail(id);
}

const red = { pass: false, total: 1, passed: 0, exitCode: 1, output: "failureType: 'testCodeFailure'" };
const green = { pass: true, total: 1, passed: 1, exitCode: 0, output: '' };

test('a failed read tool is shown but does not fail a read-only turn', async () => {
  const { root, controller } = board({ turn: () => ({ text: '已核对', toolEvents: [{ name: 'read_file', path: 'x', ok: false, text: 'outside' }] }) });
  try {
    const task = await controller.create({ project: root, kind: 'read', prompt: '看看', files: [], cases: [] });
    await controller.act(task.id, 'run', {});
    const done = await settle(controller, task.id);
    assert.equal(done.stage, 'review', done.error);
    assert.equal(done.processTurns?.[0].status, 'done');
  } finally { await controller.close(); }
});

test('an executor turn fails only when its last apply_edit failed', async () => {
  let edits = [{ name: 'apply_edit', path: 'a.md', ok: false, text: 'hash' }, { name: 'apply_edit', path: 'a.md', ok: true, text: 'ok' }];
  const { root, controller } = board({ 'run-case': (args) => args.actor === 'executor' ? red : green, turn: () => ({ text: '改好了', toolEvents: edits }) });
  try {
    const recovered = await controller.create({ project: root, kind: 'large', prompt: '改', files: ['a.md'], cases: ['a.test.mjs'] });
    await controller.act(recovered.id, 'approve', { specHash: recovered.specHash });
    assert.equal((await settle(controller, recovered.id)).stage, 'finished');
    edits = [{ name: 'apply_edit', path: 'a.md', ok: true, text: 'ok' }, { name: 'apply_edit', path: 'a.md', ok: false, text: 'hash' }];
    const broken = await controller.create({ project: root, kind: 'large', prompt: '改', files: ['a.md'], cases: ['a.test.mjs'] });
    await controller.act(broken.id, 'approve', { specHash: broken.specHash });
    const failed = await settle(controller, broken.id);
    assert.equal(failed.stage, 'attention');
    assert.match(failed.error, /修改/);
  } finally { await controller.close(); }
});

test('abort reasons reach the operator in plain Chinese', async () => {
  for (const [reason, message] of [['idle', /180 秒无响应/], ['safety-cap', /30 分钟上限/], ['caller', /已停止/]] as const) {
    const { root, controller } = board({ turn: () => ({ aborted: true, abortReason: reason, text: '', toolEvents: [] }) });
    try {
      const task = await controller.create({ project: root, kind: 'read', prompt: '看看', files: [], cases: [] });
      await controller.act(task.id, 'run', {});
      assert.match((await settle(controller, task.id)).error, message);
    } finally { await controller.close(); }
  }
});

test('a green baseline proceeds for non-source files and when requireRed is false', async () => {
  const { root, calls, controller } = board({ 'run-case': () => green, turn: () => ({ text: '完成', toolEvents: [] }) });
  try {
    const docs = await controller.create({ project: root, kind: 'large', prompt: '改文档', files: ['README.md'], cases: ['a.test.mjs'] });
    assert.equal(docs.requireRed, false);
    assert.equal(calls.find((call) => call.action === 'new')?.args.requireRed, false);
    await controller.act(docs.id, 'approve', { specHash: docs.specHash });
    assert.equal((await settle(controller, docs.id)).stage, 'finished');

    const strict = await controller.create({ project: root, kind: 'large', prompt: '改代码', files: ['a.mjs'], cases: ['a.test.mjs'] });
    assert.equal(strict.requireRed, true);
    await controller.act(strict.id, 'approve', { specHash: strict.specHash });
    assert.match((await settle(controller, strict.id)).error, /基线用例已全部通过/);

    const relaxed = await controller.create({ project: root, kind: 'large', prompt: '改代码', files: ['a.mjs'], cases: ['a.test.mjs'], requireRed: false, inheritRegression: true });
    assert.equal(calls.filter((call) => call.action === 'new').at(-1)?.args.inheritRegression, true);
    await controller.act(relaxed.id, 'approve', { specHash: relaxed.specHash });
    assert.equal((await settle(controller, relaxed.id)).stage, 'finished');
  } finally { await controller.close(); }
});

test('any explicit model id is accepted within bounds', async () => {
  const { root, controller } = board({});
  try {
    assert.equal((await controller.create({ project: root, kind: 'read', prompt: '看看', files: [], cases: [], modelId: 'zhipu/glm-5.3-flash' })).modelId, 'zhipu/glm-5.3-flash');
    await assert.rejects(() => controller.create({ project: root, kind: 'read', prompt: '看看', files: [], cases: [], modelId: 'x'.repeat(201) }), /模型/);
    await assert.rejects(() => controller.create({ project: root, kind: 'read', prompt: '看看', files: [], cases: [], modelId: '  ' }), /模型/);
  } finally { await controller.close(); }
});

test('a finished task whose files changed is shown stale without being moved to attention', async () => {
  let changed = false;
  const { root, controller } = board({
    turn: () => ({ text: '结论', toolEvents: [] }),
    receipt: () => ({ status: changed ? 'unverified' : 'finished', changed, recordedStatus: 'finished', checks: [] }),
  });
  try {
    const task = await controller.create({ project: root, kind: 'read', prompt: '看看', files: [], cases: [] });
    await controller.act(task.id, 'run', {}); await settle(controller, task.id);
    await controller.act(task.id, 'accept', { note: '已核对' }); await settle(controller, task.id);
    changed = true;
    const viewed = await controller.inspect(task.id);
    assert.equal(viewed.stage, 'finished');
    assert.equal(viewed.stale, true);
    assert.equal(viewed.receipt?.changed, true);
    assert.equal(controller.detail(task.id).stage, 'finished');
    assert.equal(controller.detail(task.id).stale, undefined);
  } finally { await controller.close(); }
});

test('rework runs another executor turn with the note and then verifies; reconcile resets the host', async () => {
  let verifierPasses = false;
  const { root, calls, controller } = board({
    'run-case': (args) => args.actor === 'executor' ? red : verifierPasses ? green : red,
    turn: () => ({ text: '改了', toolEvents: [] }),
  });
  try {
    assert.ok(workbenchActions.includes('rework') && workbenchActions.includes('reconcile'));
    const task = await controller.create({ project: root, kind: 'large', prompt: '改', files: ['a.mjs'], cases: ['a.test.mjs'] });
    await assert.rejects(() => controller.act(task.id, 'rework', { note: '再试' }));
    await controller.act(task.id, 'approve', { specHash: task.specHash });
    assert.equal((await settle(controller, task.id)).stage, 'attention');
    await assert.rejects(() => controller.act(task.id, 'rework', { note: '' }));
    verifierPasses = true;
    await controller.act(task.id, 'rework', { note: '请处理边界值' });
    assert.equal((await settle(controller, task.id)).stage, 'finished');
    const rework = calls.filter((call) => call.action === 'turn').at(-1);
    assert.equal(rework?.args.role, 'executor');
    assert.equal(rework?.question, '请处理边界值');

    verifierPasses = false;
    const second = await controller.create({ project: root, kind: 'large', prompt: '改', files: ['a.mjs'], cases: ['a.test.mjs'] });
    await controller.act(second.id, 'approve', { specHash: second.specHash });
    await settle(controller, second.id);
    await controller.act(second.id, 'reconcile', {});
    const reconciled = await settle(controller, second.id);
    assert.equal(reconciled.stage, 'attention');
    assert.deepEqual(calls.filter((call) => call.action === 'recover').at(-1)?.args, { id: second.id, mode: 'reconcile' });
  } finally { await controller.close(); }
});

test('in parallel mode one task\'s long turn does not block another task or read-only receipts', async () => {
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  let first = true;
  const { root, controller } = board({
    turn: async () => { if (first) { first = false; await hold; } return { text: '好', toolEvents: [] }; },
  }, { parallel: true });
  try {
    const slow = await controller.create({ project: root, kind: 'read', prompt: '慢', files: [], cases: [] });
    await controller.act(slow.id, 'run', {});
    const quick = await Promise.race([
      (async () => {
        const fast = await controller.create({ project: root, kind: 'read', prompt: '快', files: [], cases: [] });
        await controller.act(fast.id, 'run', {});
        return (await settle(controller, fast.id)).stage;
      })(),
      new Promise((resolve) => setTimeout(() => resolve('blocked'), 1500)),
    ]);
    assert.equal(quick, 'review');
  } finally { release(); await controller.close(); }
});
