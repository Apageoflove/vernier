/** A1: write roots are unconditional, and every child environment is built by child-env. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { childEnv, forcedCacheEnv, isSecretEnvKey, minimalChildEnv } from '../../src/chat/child-env.ts';
import { decide } from '../../src/chat/permissions.ts';
import { defaultCommandAllowlist } from '../../src/chat/store.ts';
import { SYSTEM_DRIVE_ROOT, describeWriteRoots, harnessRoot, insideWriteRoots, scratchRoot, writeDataRoot, writeRootRefusal, writeRoots } from '../../src/security/write-roots.ts';
import { isInsidePath, isWindows } from '../../src/platform.ts';
import { tmpRoot } from '../helpers/platform.ts';

const worker = fileURLToPath(new URL('../../src/chat/user-hooks-worker.ts', import.meta.url));
mkdirTmp();
function mkdirTmp() { /* tmpRoot is created by the helper on import */ }

test('the system drive is never a write root, with or without a project', () => {
  if (!isWindows) {
    for (const target of ['/', '/etc/hosts', '/usr/local/a', '/proc/self', '/var/log/x', '/opt/bin/x']) {
      assert.ok(writeRootRefusal(target, '/'), target);
      assert.equal(insideWriteRoots(target, '/'), false, target);
    }
    assert.equal(writeRootRefusal('src/index.ts', '/home/user/project'), null);
    assert.equal(insideWriteRoots('/home/user/project/x', '/home/user/project'), true);
    assert.ok(writeRootRefusal('/home/other/x', '/home/user/project'));
    return;
  }
  for (const project of [undefined, tmpRoot, 'F:\\harness\\some-project']) {
    assert.equal(writeRoots(project).some((root) => root.toUpperCase().startsWith('C:')), false, String(project));
    for (const target of ['C:\\', 'C:\\Windows\\System32\\drivers\\etc\\hosts', 'C:/Users/x/a.txt', 'c:\\temp\\x']) {
      const refusal = writeRootRefusal(target, project);
      assert.ok(refusal, `${target} must be refused`);
      assert.match(refusal!.reason, /系统盘/);
      assert.equal(insideWriteRoots(target, project), false);
    }
  }
  assert.equal(SYSTEM_DRIVE_ROOT.toUpperCase(), 'C:\\');
});

test('writes inside the data root, its tmp and the project are allowed', () => {
  assert.equal(writeRootRefusal(join(scratchRoot(), 'x.txt')), null);
  assert.equal(writeRootRefusal(join(scratchRoot(), 'deep', 'nested', 'x.txt')), null);
  assert.equal(writeRootRefusal(join(tmpRoot, 'inside.txt')), null);
  const project = mkdtempSync(join(tmpRoot, 'write-roots-project-'));
  after(() => rmSync(project, { recursive: true, force: true }));
  assert.equal(writeRootRefusal(join(project, 'src', 'a.ts'), project), null);
  assert.equal(writeRootRefusal('src/a.ts', project), null);
});

test('writes outside every root are refused, including other drives and UNC paths', () => {
  const project = mkdtempSync(join(tmpRoot, 'write-roots-outside-'));
  after(() => rmSync(project, { recursive: true, force: true }));
  for (const target of isWindows ? ['E:\\agent\\x.txt', 'D:\\data\\x', '\\\\server\\share\\x', '/etc/passwd'] : ['/etc/passwd', '/usr/bin/x', '/mnt/other/x']) {
    assert.ok(writeRootRefusal(target, project), `${target} must be refused`);
    assert.equal(insideWriteRoots(target, project), false);
  }
  // A sibling that merely shares a string prefix with a root is not inside it.
  assert.ok(writeRootRefusal(harnessRoot() + '-other/x.txt'), 'prefix sibling of the harness root');
  assert.equal(isInsidePath(harnessRoot(), harnessRoot() + '-other/x.txt'), false, 'the prefix check is real');
  // Everything under the harness root, the data root and the project is writable.
  assert.equal(writeRootRefusal(join(harnessRoot(), 'research', 'x.md')), null);
  assert.equal(writeRootRefusal(join(writeDataRoot(), 'chat', 'x.db')), null);
  // A traversal out of the project lands outside the roots and is refused.
  assert.ok(writeRootRefusal(join(project, '..', '..', '..', '..', 'Windows', 'x.txt'), project));
});

test('the allowlist ignores the live environment, so a rewritten HOME cannot move it', () => {
  const before = writeRoots();
  const saved = { ...process.env };
  try {
    process.env.HARNESS_DATA_ROOT = 'C:\\hijack';
    process.env.TEMP = 'C:\\Windows\\Temp';
    process.env.TMP = 'C:\\Windows\\Temp';
    assert.deepEqual(writeRoots(), before);
    assert.ok(writeRootRefusal('C:\\hijack\\x.txt'));
  } finally {
    for (const key of ['HARNESS_DATA_ROOT', 'TEMP', 'TMP']) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
  }
});

test('doctor lines name every writable root and the read-only system drive', () => {
  if (!isWindows) {
    const linux = describeWriteRoots('/home/user/project');
    assert.ok(linux.includes('可写 /home/user/project'));
    assert.ok(linux.includes('只读 /etc'));
    assert.ok(!linux.includes('只读 /'));
    return;
  }
  const lines = describeWriteRoots('F:\\harness\\proj');
  assert.ok(lines.some((line) => line.startsWith('可写 ') && line.includes('proj')));
  assert.ok(lines.some((line) => line.startsWith('只读 C:')));
  assert.equal(lines.filter((line) => line.startsWith('可写 ')).length, writeRoots('F:\\harness\\proj').length);
});

test('a minimal child environment forces F-drive temp and cache and carries no parent secrets', () => {
  const env = minimalChildEnv({ ELECTRON_RUN_AS_NODE: '1' });
  assert.equal(env.ELECTRON_RUN_AS_NODE, '1');
  for (const [key, value] of Object.entries(forcedCacheEnv())) {
    assert.equal(env[key], value, key);
    if (key === 'TEMP' || key === 'TMP' || key === 'TMPDIR') assert.ok(!value.toUpperCase().startsWith('C:'), `${key} must not be on C:`);
  }
  assert.equal(env.TEMP, env.TMP);
  assert.equal(env.TMP, env.TMPDIR);
  // Nothing beyond the OS start-up variables, the forced layout and the explicit extras.
  const osKeys = isWindows
    ? ['SystemRoot', 'SystemDrive', 'WINDIR', 'COMSPEC', 'PATHEXT', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE']
    : ['LANG', 'LC_ALL'];
  const allowed = new Set([...Object.keys(forcedCacheEnv()), 'ELECTRON_RUN_AS_NODE', ...osKeys]);
  for (const key of Object.keys(env)) assert.ok(allowed.has(key), `unexpected inherited variable ${key}`);
});

test('a minimal child environment is F-drive even when the parent has no temp variables at all', () => {
  const env = minimalChildEnv({}, {});
  assert.equal(env.TEMP, scratchRoot());
  assert.equal(env.TMP, scratchRoot());
  assert.equal(env.TMPDIR, scratchRoot());
  assert.ok(!env.TEMP!.toUpperCase().startsWith('C:'));
  assert.equal(env.SystemRoot, undefined, 'an empty parent environment yields no OS variables');
});

test('childEnv keeps PATH but drops credential variables', () => {
  const base = { PATH: 'F:\\bin', TEMP: 'C:\\Windows\\Temp', OPENAI_API_KEY: 'sk-live-abcdefghijklmnopqrstuvwxyz', MAGPIE_TOKEN: 'x', MY_APP_SECRET: 'y', SAFE_VALUE: 'z' };
  const env = childEnv(base);
  assert.equal(env.PATH, 'F:\\bin');
  assert.equal(env.SAFE_VALUE, 'z');
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.MAGPIE_TOKEN, undefined);
  assert.equal(env.MY_APP_SECRET, undefined);
  assert.equal(env.TEMP, scratchRoot());
  assert.equal(childEnv(base, {}, { keepSecrets: ['OPENAI_API_KEY'] }).OPENAI_API_KEY, base.OPENAI_API_KEY);
  assert.equal(isSecretEnvKey('ANTHROPIC_API_KEY'), true);
  assert.equal(isSecretEnvKey('PATH'), false);
  assert.equal(isSecretEnvKey('TEMP'), false);
});

test('a hook worker spawned with the minimal environment still answers and writes nothing to C:', () => {
  const env = minimalChildEnv({ ELECTRON_RUN_AS_NODE: '1' });
  const result = spawnSync(process.execPath, [worker], {
    input: JSON.stringify({ builtin: 'completion-gate', blocks: [{ kind: 'text', id: 't', text: '测试全部通过' }], database: '', conversationId: 'c' }),
    encoding: 'utf8', env, cwd: tmpRoot, windowsHide: true, timeout: 20000,
  });
  assert.equal(result.error, undefined, String(result.error));
  assert.equal(result.status, 2);
  assert.match(result.stdout, /缺少实跑证据/);
});

test('every permission mode refuses a write to the system drive, with or without protectedRoots', () => {
  const project = mkdtempSync(join(tmpRoot, 'write-roots-modes-'));
  after(() => rmSync(project, { recursive: true, force: true }));
  for (const mode of ['ask', 'auto-edit', 'full', 'all'] as const) {
    for (const extra of [{}, { protectedRoots: [] }, { protectedRoots: ['E:\\'] }]) {
      for (const tool of ['write', 'edit']) {
        for (const path of isWindows ? ['C:/Users/x/a.txt', 'C:\\Windows\\win.ini', 'c:/temp/x'] : ['/etc/hosts', '/usr/bin/x', '/proc/self/status']) {
          const decision = decide({ tool, args: { path }, mode, project, ...extra });
          assert.equal(decision.decision, 'deny', `${tool} ${path} ${mode} ${JSON.stringify(extra)}`);
          assert.match(decision.reason, isWindows ? /系统盘/ : /受保护/);
        }
      }
    }
  }
  // Reading the same paths is untouched by this rule.
  assert.equal(decide({ tool: 'read', args: { path: isWindows ? 'C:/Users/x/a.txt' : '/etc/hosts' }, mode: 'full', project }).decision, 'allow');
});

test('a shell command may not write to the Windows system drive in any mode', { skip: !isWindows }, () => {
  const project = mkdtempSync(join(tmpRoot, 'write-roots-shell-'));
  after(() => rmSync(project, { recursive: true, force: true }));
  const commands = [
    'Set-Content C:\\Users\\x\\a.txt -Value y',
    'Out-File -FilePath C:\\temp\\a.txt',
    'Copy-Item a.txt C:\\temp\\b.txt',
    'New-Item C:\\temp\\dir -ItemType Directory',
    'curl https://example.com/x -o C:\\temp\\x',
    'git status > C:\\temp\\out.txt',
    'echo hi > C:/temp/out.txt',
    'node build.js 2> C:\\temp\\err.txt',
  ];
  for (const mode of ['ask', 'auto-edit', 'full', 'all'] as const) {
    for (const tool of ['powershell', 'bash']) {
      for (const command of commands) {
        const decision = decide({ tool, args: { command }, mode, project, settingsAllowlist: defaultCommandAllowlist });
        assert.equal(decision.decision, 'deny', `${tool} ${command} ${mode}`);
        assert.match(decision.reason, /系统盘/);
      }
    }
  }
  // Reading from and writing inside the project stay as before.
  assert.equal(decide({ tool: 'powershell', args: { command: 'Get-Content C:\\Windows\\win.ini' }, mode: 'ask', project }).decision, 'ask');
  assert.equal(decide({ tool: 'powershell', args: { command: 'git status > out.txt' }, mode: 'full', project }).decision, 'allow');
  assert.equal(decide({ tool: 'powershell', args: { command: 'Set-Content src\\a.txt -Value y' }, mode: 'auto-edit', project }).decision, 'ask',
    'Set-Content is not allowlisted; the system-drive rule never turns an ask into an allow');
  assert.equal(decide({ tool: 'powershell', args: { command: 'git status' }, mode: 'auto-edit', project, settingsAllowlist: defaultCommandAllowlist }).decision, 'allow');
});
