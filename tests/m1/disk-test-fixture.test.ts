/** Check where importing the shared test fixture can create scratch directories. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { test } from 'node:test';

const helper = new URL('../helpers/platform.ts', import.meta.url).href;

test('fixture import without an explicit data root follows the host disk policy', t => {
  const isWindows = process.platform === 'win32';
  const scratchRoot = process.env.HARNESS_TEST_TMP || (isWindows ? '' : tmpdir());
  assert.ok(scratchRoot, 'Set HARNESS_TEST_TMP under the authorized Windows test data root');
  const base = realpathSync(scratchRoot);
  const drive = parse(base).root.slice(0, 2);
  if (isWindows) {
    assert.match(drive, /^[a-z]:$/i, 'Use a local drive for the fixture profile');
    assert.notEqual(drive.toUpperCase(), (process.env.SystemDrive || 'C:').toUpperCase(), 'Use a non-system drive for the fixture profile');
  }
  const fixture = mkdtempSync(join(base, 'trutina-disk-fixture-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const profile = join(fixture, 'profile');
  const appdata = join(profile, 'appdata');
  const childTemp = join(fixture, 'temp');
  mkdirSync(appdata, { recursive: true });
  mkdirSync(childTemp);

  // Drop inherited fixture configuration before importing the helper. Treat the
  // disposable profile volume as the system drive to exercise the Windows guard.
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    delete process.env.HARNESS_DATA_ROOT;
    delete process.env.HARNESS_TEST_TMP;
    delete process.env.HARNESS_DATA_POINTER;
    if (process.platform === 'win32') process.env.SystemDrive = process.argv[2];
    const { tmpRoot } = await import(process.argv[1]);
    process.stdout.write(tmpRoot);
  `, helper, drive], {
    cwd: fixture, encoding: 'utf8', timeout: 10_000,
    env: {
      ...process.env, HOME: profile, USERPROFILE: profile, APPDATA: appdata, LOCALAPPDATA: appdata,
      XDG_DATA_HOME: appdata, XDG_CONFIG_HOME: appdata,
      TEMP: childTemp, TMP: childTemp, TMPDIR: childTemp,
    },
  });
  assert.ifError(result.error);
  const defaultRoot = join(appdata, isWindows ? 'Trutina' : 'trutina');
  if (isWindows) {
    assert.deepEqual({ status: result.status, created: existsSync(defaultRoot) },
      { status: 1, created: false }, result.stderr || result.stdout);
    assert.match(result.stderr, /Windows test fixtures require HARNESS_DATA_ROOT/);
    assert.match(result.stderr, /TEMP\/TMP\/TMPDIR.*authorized non-system drive/);
  } else {
    const expected = join(defaultRoot, 'tmp');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, expected);
    assert.ok(statSync(expected).isDirectory());
  }
});
