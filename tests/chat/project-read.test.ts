import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { decide } from '../../src/chat/permissions.ts';
import { checkedFileEncoding, projectReadTool, READ_WHOLE_LIMIT } from '../../src/chat/project-read.ts';
import { tmpRoot } from '../helpers/platform.ts';

test('project read uses the authorized SDK filename with a different execution cwd', async t => {
  const project = mkdtempSync(join(tmpRoot, 'project-read-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const cwd = join(project, 'session');
  mkdirSync(cwd);
  const path = join(project, 'Notes 10\u202fAM.txt');
  writeFileSync(path, 'meeting notes');
  const args = { path: '@Notes 10 AM.txt' };
  const verdict = decide({ tool: 'read', project, args, mode: 'full' });
  assert.equal(verdict.decision, 'allow');
  assert.equal(verdict.path, path);
  const tool = projectReadTool(project, () => verdict.path);
  const ctx = { cwd } as Parameters<typeof tool.execute>[4];
  const result = await tool.execute('notes', args, undefined, undefined, ctx);
  assert.equal(result.structuredContent, 'meeting notes');
});

test('pre-aborted project read stops before target lookup', async () => {
  const tool = projectReadTool(tmpRoot, () => assert.fail('unexpected target lookup'));
  await assert.rejects(tool.execute('notes', { path: 'notes.txt' }, AbortSignal.abort(), undefined,
    {} as Parameters<typeof tool.execute>[4]), /Operation aborted/);
});

test('GBK pages keep line offsets across a split multibyte character', async t => {
  const project = mkdtempSync(join(tmpRoot, 'project-read-page-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const path = 'pages.txt';
  writeFileSync(join(project, path), Buffer.concat([Buffer.alloc(5 * 65536 - 2, 'a'), Buffer.from([10, 0xd6, 0xd0, 10]), Buffer.from('end')]));
  const tool = projectReadTool(project);
  const ctx = { cwd: project } as Parameters<typeof tool.execute>[4];
  const page = (offset: number) => tool.execute('page', { path, offset, limit: 1 }, undefined, undefined, ctx);
  assert.equal((await page(2)).structuredContent, '【文件编码：GBK/GB18030】\n中\n\n[1 more lines in file. Use offset=3 to continue.]');
  assert.equal((await page(3)).structuredContent, '【文件编码：GBK/GB18030】\nend');
});

test('cancelling a pending EOF check rejects the caller immediately', async () => {
  const controller = new AbortController();
  const pending = checkedFileEncoding(import.meta.filename, controller.signal);
  controller.abort();
  await assert.rejects(pending, /Operation aborted/);
});

// ---------------------------------------------------------------------------
// Phase C / C6: a whole-file read above 25 KB is intercepted. The model is told the size and shown how to
// page; a paged read (offset/limit) of the same file is untouched. Limit: READ_WHOLE_LIMIT exported below.
// ---------------------------------------------------------------------------
function bigFile(t: { after: (fn: () => void) => void }, bytes: number, line = 'x'.repeat(99) + '\n') {
  const project = mkdtempSync(join(tmpRoot, 'project-read-big-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const path = join(project, 'big.txt');
  const text = line.repeat(Math.ceil(bytes / line.length)).slice(0, bytes);
  writeFileSync(path, text);
  const tool = projectReadTool(project);
  const ctx = { cwd: project } as Parameters<typeof tool.execute>[4];
  return { path, text, tool, ctx };
}

test('C6-01 READ_WHOLE_LIMIT is 25 KB', () => {
  assert.equal(READ_WHOLE_LIMIT, 25 * 1024);
});

test('C6-02 a whole-file read above 25 KB is refused with size and paging guidance, not dumped', async t => {
  const { text, tool, ctx } = bigFile(t, 26 * 1024);
  const result = await tool.execute('big', { path: 'big.txt' }, undefined, undefined, ctx);
  const body = String(result.structuredContent ?? result.content.find(p => p.type === 'text')?.text ?? '');
  assert.ok(!body.includes(text.slice(0, 2000)), 'the file body must not be returned');
  assert.match(body, /25\s*KB/, 'the refusal names the limit');
  assert.match(body, /offset|limit/i, 'the refusal says how to page');
  assert.match(body, /26\s*KB|26624/, 'the refusal names the actual size');
  // The paging guidance must be about THIS file: its line count is not derivable from the limit alone.
  const expectedLines = text.split('\n').length;
  assert.ok(body.includes(`约 ${expectedLines} 行`), `the refusal tells the model how many lines to page through (expected ${expectedLines})`);
  assert.ok(result.details?.truncation?.truncated, 'the interception is reported as a truncation so observers do not treat it as a full read');
});

test('C6-03 a whole-file read at or below 25 KB is returned in full', async t => {
  const { text, tool, ctx } = bigFile(t, 25 * 1024);
  const result = await tool.execute('big', { path: 'big.txt' }, undefined, undefined, ctx);
  assert.equal(result.structuredContent, text);
});

test('C6-04 a paged read (offset+limit) of a file above 25 KB is not intercepted', async t => {
  const { tool, ctx } = bigFile(t, 60 * 1024);
  const first = await tool.execute('big', { path: 'big.txt', offset: 1, limit: 3 }, undefined, undefined, ctx);
  assert.match(String(first.structuredContent), /x{99}/, 'a paged read still returns real lines');
  const last = await tool.execute('big', { path: 'big.txt', offset: 600, limit: 2000 }, undefined, undefined, ctx);
  assert.doesNotMatch(String(last.structuredContent), /25\s*KB/, 'paging past the intercept never mentions the limit');
});

test('C6-05 a whole-file read of a large file with offset but no limit is still intercepted', async t => {
  const { tool, ctx } = bigFile(t, 40 * 1024);
  const result = await tool.execute('big', { path: 'big.txt', offset: 1 }, undefined, undefined, ctx);
  assert.match(String(result.structuredContent), /25\s*KB/, 'offset alone is still a whole read from that line');
});
