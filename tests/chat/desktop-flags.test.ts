// Keep the desktop opt-in separate from the CLI and preserve individual opt-outs across upgrades.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { defaultSettings, featureEnabled, loadSettings } from '../../src/chat/store.ts';
import { FEATURE_FLAG_NAMES } from '../../src/chat/types.ts';
import { settingsView } from '../workbench/next-retrieve-fixture.mjs';
import { tmpRoot } from '../helpers/platform.ts';

test('desktop exposes exactly nine working toggles, retaining opt-outs and unchanged permission defaults', async t => {
  const root = mkdtempSync(join(tmpRoot, 'desktop-flags-'));
  const previous = process.env.HARNESS_DESKTOP;
  t.after(() => {
    if (previous === undefined) delete process.env.HARNESS_DESKTOP;
    else process.env.HARNESS_DESKTOP = previous;
    rmSync(root, { recursive: true, force: true });
  });
  delete process.env.HARNESS_DESKTOP;
  const plain = defaultSettings();
  process.env.HARNESS_DESKTOP = '1';
  const defaults = defaultSettings();
  assert.deepEqual({ ...defaults, features: undefined }, { ...plain, features: undefined });
  assert.equal(FEATURE_FLAG_NAMES.length, 9);
  const fresh = loadSettings(join(root, 'fresh')).get();
  const { find, d, calls, tick } = await settingsView(t, 'SettingsGeneral', { settings: fresh });
  assert.equal(d.querySelectorAll('[data-feature-toggle]').length, 9);
  for (const name of FEATURE_FLAG_NAMES) {
    assert.equal(fresh.features?.[name], true, name);
    assert.equal(featureEnabled({}, name), true, name);
    const toggle = find<HTMLInputElement>('[data-feature-toggle="' + name + '"]');
    assert.ok(toggle, name);
    assert.equal(toggle.checked, true, name);
    const count = calls.length;
    toggle.click();
    await tick();
    assert.equal(calls.length, count + 1);
    assert.deepEqual(structuredClone(calls[count].patch), { features: { [name]: false } });
    assert.equal(toggle.checked, false, name);
  }
  const file = join(root, 'chat/settings.json');
  mkdirSync(join(root, 'chat'), { recursive: true });
  const original = JSON.stringify({ settingsVersion: 3, features: { turnReview: false, planGate: 0 } });
  writeFileSync(file, original);
  const loaded = loadSettings(root);
  assert.equal(loaded.get().features?.turnReview, false);
  assert.equal(loaded.get().features?.planGate, true);
  assert.equal(readFileSync(file, 'utf8'), original);
  loaded.update({ features: { queueBar: false } });
  const saved = loadSettings(root).get();
  for (const key of FEATURE_FLAG_NAMES) assert.equal(featureEnabled(saved, key), !['turnReview', 'queueBar'].includes(key));
  delete process.env.HARNESS_DESKTOP;
  for (const key of FEATURE_FLAG_NAMES) assert.equal(featureEnabled(defaultSettings(), key), false);
});
