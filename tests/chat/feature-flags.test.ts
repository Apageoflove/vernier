// Feature flag table (settings.features): defaults, patch validation and persistence.
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { applySettingsPatch, defaultSettings, featureEnabled, loadSettings } from '../../src/chat/store.ts';
import { FEATURE_FLAG_NAMES } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';

const root = `${tmpRoot}/harness-feature-flags-` + process.pid;
mkdirSync(root, { recursive: true });
after(() => rmSync(root, { recursive: true, force: true }));

test('every feature flag is off by default', () => {
  const settings = defaultSettings();
  assert.equal(FEATURE_FLAG_NAMES.length, 9);
  for (const name of FEATURE_FLAG_NAMES) assert.equal(featureEnabled(settings, name), false, name);
  for (const name of FEATURE_FLAG_NAMES) assert.equal(featureEnabled({ ...settings, features: undefined }, name), false, `${name} without features`);
});

test('patching one flag turns only that flag on and survives a reload', () => {
  const runtime = join(root, 'persist');
  const settings = loadSettings(runtime);
  const next = settings.update({ features: { planGate: true } });
  assert.equal(featureEnabled(next, 'planGate'), true);
  for (const name of FEATURE_FLAG_NAMES.filter((name) => name !== 'planGate')) assert.equal(featureEnabled(next, name), false, name);
  const reloaded = loadSettings(runtime).get();
  assert.equal(featureEnabled(reloaded, 'planGate'), true);
  assert.equal(featureEnabled(reloaded, 'queueBar'), false);
});

test('unknown flag names are dropped', () => {
  const next = applySettingsPatch(defaultSettings(), { features: { notAFlag: true, queueBar: true } });
  assert.equal(featureEnabled(next, 'queueBar'), true);
  assert.equal(Object.hasOwn(next.features ?? {}, 'notAFlag'), false);
});

test('non-boolean flag values are rejected and the previous value is kept', () => {
  const on = applySettingsPatch(defaultSettings(), { features: { turnReview: true } });
  const next = applySettingsPatch(on, { features: { turnReview: 'false', expertCards: 1 } });
  assert.equal(featureEnabled(next, 'turnReview'), true);
  assert.equal(featureEnabled(next, 'expertCards'), false);
  assert.equal(applySettingsPatch(on, { features: 'all-on' }).features?.turnReview, true);
});

test('a settings file written before features existed loads normally', () => {
  const runtime = join(root, 'legacy');
  mkdirSync(join(runtime, 'chat'), { recursive: true });
  writeFileSync(join(runtime, 'chat', 'settings.json'), JSON.stringify({ settingsVersion: 3, theme: 'dark', subagents: { maxParallel: 5 } }));
  const loaded = loadSettings(runtime).get();
  assert.equal(loaded.theme, 'dark');
  assert.equal(loaded.subagents.maxParallel, 5);
  for (const name of FEATURE_FLAG_NAMES) assert.equal(featureEnabled(loaded, name), false, name);
});
