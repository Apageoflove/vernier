/**
 * Phase C / C3: limits.ts is the single source of truth for the harness's numeric ceilings.
 *
 * Each test reads the real source file and asserts that the ceiling is imported from limits.ts rather than
 * spelled inline. A mutation that re-inlines a number, or that drifts limits.ts from the call site, fails here.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { limits, settingsLimits } from '../../src/chat/limits.ts';

const src = (rel: string) => readFileSync(new URL(`../../src/chat/${rel}`, import.meta.url), 'utf8');

test('C3-01 limits.ts exposes the ceilings with the values the call sites used inline', () => {
  assert.equal(limits.parallelWriters, 3);
  assert.equal(limits.replanRounds, 3);
  assert.equal(limits.stopHookReruns, 3);
  assert.equal(limits.consecutiveToolErrorsPromptAt, 2);
  assert.equal(limits.rulesBytes, 20 * 1024);
  assert.equal(limits.readWholeBytes, 25 * 1024);
  assert.equal(limits.attachmentInlineBytes, 200 * 1024);
  assert.equal(limits.breakerSameErrorPromptAt, 2);
  assert.equal(limits.breakerSameErrorRefuseAt, 3);
  assert.equal(limits.breakerTimeoutPromptAt, 2);
  assert.equal(limits.breakerTimeoutRefuseAt, 3);
  assert.equal(limits.breakerStaleMs, 15 * 60_000);
  assert.equal(limits.evidenceMemory, 512);
  assert.ok(Object.isFrozen(limits), 'the limits object must not be editable at runtime');
});

test('C3-02 settingsLimits documents where each user-adjustable ceiling lives, and matches the code', () => {
  // The defaults named here must agree with the modules that own them; this is the AGENTS.md §6 audit as a test.
  const store = src('store.ts');
  assert.match(store, /subagents:\s*\{[^}]*maxParallel:\s*8\b/, 'store.ts default subagents.maxParallel');
  assert.equal(settingsLimits.subagentsMaxParallel.default, 8);
  assert.match(store, /compaction:\s*\{[^}]*thresholdPercent:\s*80/, 'store.ts default compaction.thresholdPercent');
  assert.equal(settingsLimits.compactionThresholdPercent.default, 80);
  assert.match(store, /shellTimeoutSec:\s*300/, 'store.ts default engine.shellTimeoutSec');
  assert.equal(settingsLimits.shellTimeoutSec.default, 300);
  const supervisor = src('supervisor-config.ts');
  assert.match(supervisor, /maxParallel:\s*Object\.freeze\(\{\s*min:\s*3,\s*max:\s*5,\s*default:\s*4\s*\}\)/, 'supervisor maxParallel range');
  assert.deepEqual([settingsLimits.supervisorMaxParallel.min, settingsLimits.supervisorMaxParallel.max, settingsLimits.supervisorMaxParallel.default], [3, 5, 4]);
});

test('C3-03 call sites import their ceiling from limits.ts; the inline spellings are gone', () => {
  const expect = (file: string, importPattern: RegExp, forbidden: RegExp, what: string) => {
    const text = src(file);
    assert.match(text, /from ["']\.\/limits\.ts["']/, `${file} must import from limits.ts`);
    assert.match(text, importPattern, `${file} must use limits.${what}`);
    assert.doesNotMatch(text, forbidden, `${file} still spells ${what} inline`);
  };
  expect('subagents.ts', /limits\.parallelWriters/, /const MAX_PARALLEL_WRITERS\s*=\s*3/, 'parallelWriters');
  expect('round-progress.ts', /limits\.replanRounds/, /emptyRounds\s*>=\s*3/, 'replanRounds');
  expect('round-progress.ts', /limits\.evidenceMemory/, /size\s*>\s*512/, 'evidenceMemory');
  expect('engine-tools.ts', /limits\.stopHookReruns/, /stopBlocks\s*<=\s*3/, 'stopHookReruns');
  expect('engine-tools.ts', /limits\.consecutiveToolErrorsPromptAt/, /consecutiveToolErrors\s*===\s*2/, 'consecutiveToolErrorsPromptAt');
  expect('prompts.ts', /limits\.rulesBytes/, /const rulesLimit\s*=\s*20 \* 1024/, 'rulesBytes');
  expect('project-read.ts', /limits\.readWholeBytes/, /READ_WHOLE_LIMIT\s*=\s*25 \* 1024/, 'readWholeBytes');
  expect('engine-input.ts', /limits\.attachmentInlineBytes/, /attachmentLimit\s*=\s*200 \* 1024/, 'attachmentInlineBytes');
  expect('breaker.ts', /limits\.breakerSameErrorRefuseAt/, /BREAKER_SAME_ERROR_REFUSE_AT\s*=\s*3/, 'breakerSameErrorRefuseAt');
  expect('breaker.ts', /limits\.breakerTimeoutRefuseAt/, /BREAKER_TIMEOUT_REFUSE_AT\s*=\s*3/, 'breakerTimeoutRefuseAt');
  expect('breaker.ts', /limits\.breakerStaleMs/, /BREAKER_STALE_AFTER_MS\s*=\s*15 \* 60_000/, 'breakerStaleMs');
});

test('C3-04 the Stop-hook rerun cap is one number everywhere, engine.ts included', () => {
  const engine = src('engine.ts');
  assert.match(engine, /from ["']\.\/limits\.ts["']/, 'engine.ts must import from limits.ts');
  assert.match(engine, /limits\.stopHookReruns/, 'engine.ts must use limits.stopHookReruns');
  assert.doesNotMatch(engine, /stopBlocks[^\n]*>\s*3/, 'engine.ts still spells the Stop-hook cap inline');
});
