import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { wrapToolDefinition } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/core/tools/tool-definition-wrapper.js';
import { decide } from '../../src/chat/permissions.ts';
import { projectBashTool, projectPowerShellTool } from '../../src/chat/project-shell.ts';

test('shell null redirections at the permission and execution entry points', async t => {
  const project = mkdtempSync(join(tmpdir(), 'i4-shell-'));
  t.after(() => rmdirSync(project));
  const windows = process.platform === 'win32';
  const modes = ['ask', 'auto-edit', 'full'] as const;
  const verdicts = (tool: string, command: string) => modes.map(mode => decide({
    tool, args: { command }, mode, project, settingsAllowlist: ['echo', 'Write-Output'],
  }).decision);
  for (const command of ['echo ok > nul', 'echo ok 2>>NUL', 'echo ok > "nul"']) {
    assert.deepEqual(verdicts('bash', command), windows ? ['deny','deny','deny'] : ['ask','ask','allow']);
  }
  async function execute(tool: 'bash' | 'powershell', command: string, expected: string) {
    const policy = verdicts(tool, command);
    assert.equal(policy[2], 'allow');
    // Standalone SDK execution needs the shell definition without its TUI renderers.
    const { renderCall: _call, renderResult: _result, ...runner } = tool === 'bash' ? projectBashTool(project) : projectPowerShellTool(project);
    const input: Parameters<typeof runner.execute>[1] = { command };
    const result = await wrapToolDefinition(runner).execute('null-test', input);
    assert.deepEqual(result.content, [{ type: 'text', text: expected }]);
    assert.deepEqual(readdirSync(project), []);
  }
  const discard = 'echo ok > /dev/null';
  assert.deepEqual(verdicts('bash', discard), ['allow','allow','allow']);
  await execute('bash', discard, '(no output)');
  for (const command of ["echo '> nul'", 'echo "> nul"']) await execute('bash', command, '> nul\n');
  if (windows) {
    for (const command of ['Write-Output ok > $null', 'Write-Output ok | Out-Null']) {
      assert.deepEqual(verdicts('powershell', command), ['allow','allow','allow']);
      await execute('powershell', command, '(no output)');
    }
    assert.deepEqual(verdicts('powershell', discard), ['ask','ask','allow']);
  }
});
