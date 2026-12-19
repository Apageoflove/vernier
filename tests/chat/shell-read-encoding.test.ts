import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createPowerShellTool } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/core/tools/powershell.js';
import { createReadTool } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/core/tools/read.js';
import { prepareInput } from '../../src/chat/engine.ts';
import { withShellPrelude } from '../../src/chat/shell-env.ts';

test('compare BOM-less Chinese text through PowerShell, read and a file attachment', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'shell-read-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = '中文样本.md';
  const text = '执衡读取中文';
  writeFileSync(join(dir, path), text, 'utf8');
  writeFileSync(join(dir, 'old.txt'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]));
  const command = [
    `$file = '${path}'`,
    '$PSVersionTable.PSVersion.ToString()',
    '[Text.Encoding]::Default.CodePage',
    'Get-Content -LiteralPath $file -Raw',
    'type -LiteralPath $file -Raw',
    'Get-Content -LiteralPath $file -Raw -Encoding UTF8',
    '$bytes = if ($PSVersionTable.PSVersion.Major -eq 5) { Get-Content $file -Encoding Byte } else { Get-Content $file -AsByteStream }',
    '[Convert]::ToBase64String($bytes)',
    'Get-Content old.txt -Raw',
  ].join('\n');
  const result = await createPowerShellTool(dir).execute('shell', { command: withShellPrelude('powershell', command, dir) });
  const output = result.content[0];
  assert.equal(output.type, 'text');
  const [version, codePage, plain, alias, explicit, bytes, old] = output.text.trimEnd().split(/\r?\n/);
  t.diagnostic(JSON.stringify({ version, codePage, plain, alias, explicit, bytes, old }));
  assert.equal(explicit, text);
  assert.equal(bytes, Buffer.from(text).toString('base64'));
  assert.equal(old, text);

  const read = await createReadTool(dir).execute('read', { path });
  assert.deepEqual(read.content, [{ type: 'text', text }]);
  const input = prepareInput(dir, '读取附件', [{ kind: 'file', path }], {
    id: 'm', label: 'M', source: 'custom', providerId: 'p', api: 'openai-completions', toolCall: true,
    reasoning: false, vision: false, contextWindow: 1000, maxOutputTokens: 100, pricing: null,
  }, { upsert: (block) => assert.fail(JSON.stringify(block)), get: () => undefined, ids: () => [], delta() {}, touch() {}, toolStart() {}, toolEnd() {} });
  assert.ok(input.text.includes(`@${join(dir, path)}\n\`\`\`\n${text}\n\`\`\``));
  assert.equal(plain, text, `Get-Content under code page ${codePage}`);
  assert.equal(alias, text);
});
