/** Exercise the candidate Windows launcher with a Node fixture that only reports its environment. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { tmpRoot, windowsOnly } from '../helpers/platform.ts';

const repo = join(import.meta.dirname, '..', '..');
const candidate = 'F:\\harness\\continuation-worktree';
const candidateGuard = `if /i "%~dp0"=="${candidate}\\" goto :development_env`;

test('the candidate launcher selects the F: development environment', { skip: windowsOnly }, async t => {
  const source = readFileSync(join(repo, 'harness.cmd'), 'utf8');
  assert.ok(source.split(/\r?\n/).includes(candidateGuard), 'the launcher selects the candidate by its exact path');
  const scratch = mkdtempSync(join(tmpRoot, 'trutina-candidate-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  let checkout = repo;
  if (repo.toLowerCase() !== candidate.toLowerCase()) {
    // Relocate only the candidate guard so other Windows checkouts exercise the same branch.
    checkout = join(scratch, 'candidate checkout');
    mkdirSync(checkout);
    const fixtureGuard = candidateGuard.replace(candidate, () => checkout);
    writeFileSync(join(checkout, 'harness.cmd'), source.replace(candidateGuard, () => fixtureGuard));
  }
  const callerAppData = join(scratch, 'caller-appdata');
  const installedRoot = join(scratch, 'installed-data');
  const pointer = join(scratch, 'installed-pointer.json');
  const callerCache = join(scratch, 'caller-cache');
  const callerTemp = join(scratch, 'caller-temp');
  for (const dir of [callerAppData, installedRoot, callerCache, callerTemp]) mkdirSync(dir);
  // A fixture pointer keeps the old branch away from real installation discovery.
  writeFileSync(pointer, JSON.stringify({ dataRoot: installedRoot }));

  const observedKeys = [
    'HARNESS_NODE_FROM_CALLER', 'HARNESS_DATA_ROOT', 'HARNESS_DATA_POINTER', 'HARNESS_PROTECT_SYSTEM_DRIVE',
    'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR', 'XDG_CACHE_HOME', 'npm_config_cache',
  ];
  const probe = join(scratch, 'node-probe.cmd');
  writeFileSync(probe, '@echo off\r\n"%TRUTINA_TEST_NODE%" "%~dp0node-probe.cjs" %*\r\nexit /b %errorlevel%\r\n');
  writeFileSync(join(scratch, 'node-probe.cjs'), `
const env = Object.fromEntries(${JSON.stringify(observedKeys)}.map(key => [key, process.env[key] ?? null]));
process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), env }));
process.exitCode = 37;
`);

  const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'system32');
  const launcher = join(checkout, 'harness.cmd');
  const customRoot = join(scratch, 'custom data');
  for (const { name, configuredRoot, expectedRoot } of [
    { name: 'uses the default data root with an installed pointer present', configuredRoot: '', expectedRoot: 'F:\\harness\\data' },
    { name: 'keeps the explicit data root and uses the fixed F: temp and cache', configuredRoot: customRoot, expectedRoot: customRoot },
  ]) {
    await t.test(name, () => {
      // --help remains non-persistent if a regression bypasses the explicit Node fixture.
      const result = spawnSync(join(system32, 'cmd.exe'), ['/d', '/s', '/c', `""${launcher}" --help"`], {
        cwd: scratch, encoding: 'utf8', timeout: 10_000, windowsVerbatimArguments: true,
        env: {
          ...process.env,
          PATH: `${scratch};${system32}`, PATHEXT: '.COM;.EXE;.BAT;.CMD',
          HARNESS_NODE: probe, TRUTINA_TEST_NODE: process.execPath,
          HARNESS_DATA_ROOT: configuredRoot, HARNESS_DATA_POINTER: pointer, HARNESS_PROTECT_SYSTEM_DRIVE: '',
          APPDATA: callerAppData, LOCALAPPDATA: callerAppData,
          TEMP: callerTemp, TMP: callerTemp, TMPDIR: callerTemp,
          XDG_CACHE_HOME: callerCache, npm_config_cache: join(callerCache, 'npm'),
        },
      });
      assert.ifError(result.error);
      assert.equal(result.status, 37, result.stderr || result.stdout);
      assert.deepEqual(JSON.parse(result.stdout), {
        argv: ['--disable-warning=ExperimentalWarning', join(checkout, 'src', 'cli.ts'), '--help'],
        env: {
          HARNESS_NODE_FROM_CALLER: '1',
          HARNESS_DATA_ROOT: expectedRoot, HARNESS_DATA_POINTER: pointer, HARNESS_PROTECT_SYSTEM_DRIVE: '1',
          APPDATA: join(expectedRoot, 'home', 'roaming'), LOCALAPPDATA: join(expectedRoot, 'home', 'local'),
          TEMP: 'F:\\harness\\tmp', TMP: 'F:\\harness\\tmp', TMPDIR: 'F:\\harness\\tmp',
          XDG_CACHE_HOME: 'F:\\harness\\cache', npm_config_cache: 'F:\\harness\\cache\\npm',
        },
      });
    });
  }
});
