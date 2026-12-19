/** Verify which Windows shell calls need an isolated process, without launching candidate code. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shellNeedsIsolation } from '../../src/chat/shell-isolation.ts';

test('ordinary inspection and quoted arguments keep the local route', () => {
  for (const [tool, command] of [
    ['powershell', "Write-Output 'node -e; npm run build'"],
    ['bash', "printf '%s' 'pwsh -Command; python script.py'"],
    ['bash', 'git status --porcelain'],
    ['powershell', 'Get-ChildItem src'],
    ['powershell', "Write-Output 'shell-ok'; Get-Date -Format 'HH:mm:ss'"],
  ] as const) assert.equal(shellNeedsIsolation(command, tool), false, command);
});

test('explicit runtimes, script launchers and dynamic syntax request isolation', () => {
  for (const [tool, command] of [
    ['powershell', 'node -e "console.log(1)"'],
    ['bash', "python -c 'print(1)'"],
    ['bash', 'npm run build'],
    ['powershell', './fixture.ps1'],
    ['powershell', 'Get-Date; npm run build'],
    ['bash', 'get-date'],
    ['powershell', '& $localCommand'],
    ['bash', 'printf "%s" "$(echo hello)"'],
    ['bash', 'env NAME=value bash ./fixture.sh'],
  ] as const) assert.equal(shellNeedsIsolation(command, tool), true, command);
});
