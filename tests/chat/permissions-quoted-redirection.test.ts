/** Redirection regressions exercise only permission decisions. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decide } from '../../src/chat/permissions.ts';
import type { PermissionMode } from '../../src/chat/types.ts';
import { isWindows, tmpRoot } from '../helpers/platform.ts';

type Shell = 'powershell' | 'bash';
const modes: PermissionMode[] = ['ask', 'auto-edit', 'full', 'all'];

/** Classify sample text without invoking any shell. */
function verdict(tool: Shell, command: string, mode: PermissionMode = 'all') {
  return decide({ tool, args: { command }, project: tmpRoot, mode });
}

test('closed literal single quotes do not trigger a system-drive write denial', { skip: !isWindows }, () => {
  const samples: ReadonlyArray<readonly [Shell, string]> = [
    ['powershell', "Write-Output 'a > C:/sample.txt'"],
    ['powershell', 'Write-Output ‘a > C:/sample.txt’'],
    ['powershell', "Write-Output 'it''s literal > C:/sample.txt'"],
    ['powershell', 'Write-Output ‘it’’s literal > C:/sample.txt’'],
    ['bash', "printf '%s\\n' 'a > C:/sample.txt'"],
    ['bash', "printf '%s\\n' 'literal \\ > C:/sample.txt'"],
  ];
  for (const [tool, command] of samples) {
    assert.equal(verdict(tool, command).decision, 'allow', command);
    assert.equal(verdict(tool, command, 'ask').decision, 'ask', command);
  }
});

test('real system-drive redirections keep their entire quoted target', { skip: !isWindows }, () => {
  const samples: ReadonlyArray<readonly [Shell, string]> = [
    ['powershell', "Write-Output 'a > C:/sample.txt' > 'C:/real report.txt'"],
    ['powershell', 'Write-Output ‘a > C:/sample.txt’ > “C:/real report.txt”'],
    ['powershell', "Write-Output 'a > C:/sample.txt' > ‘C:/real report.txt’"],
    ['powershell', `Write-Output 'a > C:/sample.txt' > "C:\\real report.txt"`],
    ['bash', "printf '%s\\n' 'a > C:/sample.txt' > \"C:/real report.txt\""],
  ];
  for (const [tool, command] of samples) {
    for (const mode of modes) {
      const result = verdict(tool, command, mode);
      assert.equal(result.decision, 'deny', `${mode}: ${command}`);
      assert.match(result.reason, /重定向到 C:[\\/]real report\.txt$/u, command);
    }
  }
});

test('ambiguous forms and Bash syntax with a true redirect retain conservative denial', { skip: !isWindows }, () => {
  const samples: ReadonlyArray<readonly [Shell, string]> = [
    ['powershell', "Write-Output 'a > C:/sample.txt"],
    ['powershell', "Write-Output @'\na > C:/sample.txt\n'@"],
    ['powershell', `Write-Output "$('a > C:/sample.txt')"`],
    ['powershell', "Write-Output 'a > C:/sample.txt'> C:/real.txt"],
    ['bash', "printf '%s\\n' 'a > C:/sample.txt"],
    ['bash', "printf '%s\\n' \\'a > C:/sample.txt"],
    ['bash', 'printf %s ‘a > C:/sample.txt’'],
    ['bash', "printf '%s\\n' 'a > C:/sample.txt'> C:/real.txt"],
    ['bash', "printf '%s\\n' 'a > C:/sample.txt' > 'C':/real.txt"],
    ['bash', "printf '%s\\n' 'a > C:/sample.txt' > /c/real.txt"],
    ['bash', "bash -c 'echo a > C:/sample.txt'"],
  ];
  for (const [tool, command] of samples) {
    assert.equal(verdict(tool, command).decision, 'deny', command);
  }
});

test('all four hard refusal categories still deny in every permission mode', { skip: !isWindows }, () => {
  const samples: ReadonlyArray<readonly [Shell, string, RegExp]> = [
    ['powershell', "Write-Output 'data' > 'C:/sample.txt'", /系统盘/u],
    ['powershell', 'Get-Content .ssh/id_rsa', /凭据目录/u],
    ['powershell', 'Clear-Disk -Number 0', /磁盘破坏/u],
    ['bash', 'rm -rf /', /递归删除/u],
  ];
  for (const [tool, command, reason] of samples) {
    for (const mode of modes) {
      const result = verdict(tool, command, mode);
      assert.equal(result.decision, 'deny', `${mode}: ${command}`);
      assert.match(result.reason, reason, command);
    }
  }
});
