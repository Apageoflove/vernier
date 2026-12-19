/** dataRoot(): HARNESS_DATA_ROOT, then the desktop's current-data-root.json pointer, then the platform default. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { agentDeniedRoots, dataPointerCandidates, dataRoot, isWindows, platformDataRoot, readDataPointer, samePath } from '../../src/platform.ts';
import { tmpRoot } from '../helpers/platform.ts';

mkdirSync(tmpRoot, { recursive: true });
const temp = mkdtempSync(join(tmpRoot, 'harness-pointer-'));
after(() => rmSync(temp, { recursive: true, force: true }));

const installData = join(temp, 'install', 'data');
const pointerFile = join(installData, 'current-data-root.json');
mkdirSync(join(installData, 'runtime'), { recursive: true });
const appData = join(temp, 'appdata');
const platformEnv = { APPDATA: appData, XDG_DATA_HOME: join(temp, 'xdg') };
const fallback = () => platformDataRoot(platformEnv);

test('the pointer is followed when HARNESS_DATA_ROOT is unset and its target exists', () => {
  writeFileSync(pointerFile, JSON.stringify({ dataRoot: installData, runtime: join(installData, 'runtime') }));
  const env = { ...platformEnv, HARNESS_DATA_POINTER: pointerFile, XDG_CONFIG_HOME: join(temp, 'none') };
  assert.ok(samePath(dataRoot(env), installData));
  const pointer = readDataPointer(env);
  assert.ok(pointer && pointer.runtime && samePath(pointer.runtime, join(installData, 'runtime')));
  assert.ok(samePath(dataRoot({ ...env, HARNESS_DATA_ROOT: join(temp, 'explicit') }), join(temp, 'explicit')), 'HARNESS_DATA_ROOT wins');
  assert.ok(agentDeniedRoots(undefined, env).write.some((p) => samePath(p, pointerFile)), 'the agent cannot rewrite the pointer');
});

test('a missing target, a bad file or a runtime outside the root falls back safely', () => {
  const env = { ...platformEnv, HARNESS_DATA_POINTER: pointerFile, XDG_CONFIG_HOME: join(temp, 'none') };
  writeFileSync(pointerFile, JSON.stringify({ dataRoot: join(temp, 'gone') }));
  assert.equal(readDataPointer(env), null);
  assert.ok(samePath(dataRoot(env), fallback()));
  writeFileSync(pointerFile, '{not json');
  assert.ok(samePath(dataRoot(env), fallback()));
  writeFileSync(pointerFile, JSON.stringify({ dataRoot: installData, runtime: join(temp, 'elsewhere') }));
  assert.equal(readDataPointer(env)?.runtime, null);
  writeFileSync(pointerFile, JSON.stringify({ dataRoot: 'relative/dir' }));
  assert.equal(readDataPointer(env), null);
});

test('platform default pointer locations', () => {
  const candidates = dataPointerCandidates({ APPDATA: appData, XDG_CONFIG_HOME: join(temp, 'cfg') });
  if (isWindows) assert.deepEqual(candidates, ['Trutina', 'ZhihengHarness'].map(name => join(appData, name, 'current-data-root.json')));
  else assert.deepEqual(candidates, ['trutina', 'zhiheng-harness'].map(name => join(temp, 'cfg', name, 'current-data-root.json')));
  const userDefault = isWindows ? join(appData, 'ZhihengHarness') : join(temp, 'cfg', 'zhiheng-harness');
  mkdirSync(userDefault, { recursive: true });
  writeFileSync(join(userDefault, 'current-data-root.json'), JSON.stringify({ dataRoot: installData }));
  assert.ok(samePath(dataRoot({ APPDATA: appData, XDG_CONFIG_HOME: join(temp, 'cfg') }), installData));
});
