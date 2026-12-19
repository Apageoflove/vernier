/**
 * Phase A / B4: a workbench task that is blocked on the operator reports `awaiting_user`.
 *
 * Red before Phase A lands, green after. Nothing here may be weakened or skipped.
 *
 * Today `Stage` (src/workbench/controller.ts:8) is
 * `'planned'|'ready'|'running'|'review'|'attention'|'finished'` — there is no state that says "the agent is
 * waiting for you". `attention` is used at controller.ts:98,196,201,207,221,243,298,391 and covers both
 * "something failed" and "something needs a decision", so the UI cannot tell the operator which.
 *
 * `awaiting_user` is added to the controller's `Stage` ONLY. `src/core/store.ts:6` keeps its own
 * `TaskStatus = 'ready'|'running'|'paused'|'finished'|'unverified'`, and the controller talks to the host
 * over `this.call('status', {id})` rather than through that type, so the two stay independent. B4-05
 * pins that: adding `awaiting_user` to `TaskStatus` would be a scope violation.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const controllerSource = readFileSync(new URL('../../src/workbench/controller.ts', import.meta.url), 'utf8');
const storeSource = readFileSync(new URL('../../src/core/store.ts', import.meta.url), 'utf8');

/** The stage set the controller must expose, in source form. */
function stageUnion(): string[] {
  const match = /type Stage = ([^;]+);/.exec(controllerSource);
  assert.ok(match, 'controller.ts must still declare `type Stage = ...`');
  return [...match[1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
}

test('B4-01 controller Stage includes awaiting_user', () => {
  const stages = stageUnion();
  assert.ok(stages.includes('awaiting_user'), `Stage must include awaiting_user, got ${stages.join('|')}`);
});

test('B4-02 every pre-existing stage survives', () => {
  const stages = stageUnion();
  for (const stage of ['planned', 'ready', 'running', 'review', 'attention', 'finished']) {
    assert.ok(stages.includes(stage), `Stage must keep ${stage}`);
  }
});

test('B4-03 awaiting_user is presented as attention, so operator actions stay enabled', () => {
  // `awaiting_user` is a finer-grained label than `attention`, not a new blocking state. If it did not map
  // back to `attention`, the frontend's actionEnabled() would disable every button and the operator could
  // not answer the question they are being asked.
  // This asserts the BEHAVIOUR of the exported mapping, not the presence of words in a comment: a comment
  // that merely mentions both names satisfied the previous form of this test while the mapping was broken
  // (caught by mutation M16).
  const mod = readFileSync(new URL('../../src/workbench/controller.ts', import.meta.url), 'utf8');
  const exported = /export function attentionStage\(stage: Stage\): Stage \{\s*return ([^;]+);\s*\}/.exec(mod);
  assert.ok(exported, 'controller.ts must export attentionStage with a single return expression');
  const expression = exported[1]!;
  assert.match(expression, /awaiting_user/, 'attentionStage must branch on awaiting_user');
  assert.match(expression, /attention/, 'attentionStage must map awaiting_user onto attention');

  // The gating must actually consult it, in both the action guard and reopenable().
  const guarded = /const gated = attentionStage\(task\.stage\);/.exec(mod);
  assert.ok(guarded, 'the action guard must gate on attentionStage(task.stage)');
  assert.match(mod, /private reopenable\(task: Task\): boolean \{\s*return attentionStage\(task\.stage\)/,
    'reopenable() must gate on attentionStage(task.stage)');
});

test('B4-04 the stage is persisted, so a reload does not lose it', () => {
  // `update()` (controller.ts:395-399) assigns task.stage then calls save(). The stage must go through
  // that path rather than being a transient in-memory flag.
  assert.match(controllerSource, /task\.stage\s*=\s*stage/, 'update() must still assign task.stage');
  assert.match(controllerSource, /private save\(task: Task\)/, 'save() must still persist the task');
});

test('B4-05 core/store.ts TaskStatus is NOT widened', () => {
  const match = /export type TaskStatus = ([^;]+);/.exec(storeSource);
  assert.ok(match, 'store.ts must still declare TaskStatus');
  const statuses = [...match[1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
  assert.deepEqual(statuses.sort(), ['finished', 'paused', 'ready', 'running', 'unverified'].sort(),
    'TaskStatus must stay unchanged: awaiting_user belongs to the controller Stage only');
});

test('B4-06 awaiting_user is distinguishable from attention in the UI copy', () => {
  // Two different operator situations must not render as the same sentence, and the frontend must not
  // disable every action while the operator is being asked for something.
  const app = readFileSync(new URL('../../workbench/classic/app.js', import.meta.url), 'utf8');
  const copy = /awaiting_user:\s*"([^"]+)"/.exec(app);
  assert.ok(copy, 'the frontend stage table must give awaiting_user its own label');
  const attention = /attention:\s*"([^"]+)"/.exec(app);
  assert.ok(attention, 'the frontend stage table must still label attention');
  assert.notEqual(copy[1], attention[1], 'awaiting_user must not reuse the attention label');
  assert.match(app, /const gated = stage === "awaiting_user" \? "attention" : stage;/,
    'actionEnabled() must present awaiting_user as attention');
});
