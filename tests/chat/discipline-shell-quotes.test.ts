/** Keep quoted data inert while detecting explicitly executed nested shell actions. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { outwardActionReason } from '../../src/chat/discipline.ts';
import { tmpRoot } from '../helpers/platform.ts';

test('Bash escapes and PowerShell doubled quotes preserve data across shell separators', () => {
  assert.equal(outwardActionReason('printf "%s" "a\\"; git push; b"', tmpRoot, 'bash'), null);
  assert.equal(outwardActionReason("Write-Output 'it''s; git push; fine'", tmpRoot, 'powershell'), null);
  assert.match(outwardActionReason('printf "%s" "a\\"; ignored"; git push', tmpRoot, 'bash') ?? '', /git push/);
});

test('scan the explicitly executed shell payload without treating trailing arguments as code', () => {
  assert.match(outwardActionReason("bash -lc 'git push' ignored", tmpRoot, 'bash') ?? '', /git push/);
  assert.match(outwardActionReason("pwsh -NoProfile -Command 'git push'", tmpRoot, 'powershell') ?? '', /git push/);
  assert.equal(outwardActionReason("bash -c 'printf %s \"$1\"' fixture 'git push'", tmpRoot, 'bash'), null);
  assert.equal(outwardActionReason("python -c 'print(1)' 'git push'", tmpRoot, 'bash'), null);
  assert.equal(outwardActionReason("bash ./test.sh 'git push' -c 'git push'", tmpRoot, 'bash'), null);
});
