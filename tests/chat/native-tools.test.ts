import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { tmpRoot } from '../helpers/platform.ts';
import { browserTarget, graphFallback, nativeToolsExtension } from '../../src/chat/native-tools.ts';
import { turnVerification } from '../../src/chat/verify-gate.ts';
import type { TurnBlock } from '../../src/chat/types.ts';

const change = (id: string): TurnBlock => ({ kind: 'change', id, change: { path: 'a.ts', before: 'a', after: 'b', patch: '-a\n+b', created: false } } as unknown as TurnBlock);
const shell = (id: string, status: 'done' | 'error', result = ''): TurnBlock => ({ kind: 'tool', id, name: 'powershell', args: { command: 'npm test' }, status, result, startedAt: '', endedAt: '' });
const verify = (verdict: 'PASS' | 'FAIL'): TurnBlock => ({ kind: 'subagent', id: 'v' + verdict, agentId: 'x', agentType: 'verify', description: '', status: 'completed', verdict } as unknown as TurnBlock);

test('verification state comes from host evidence after the last change', () => {
  assert.equal(turnVerification([shell('s', 'done')]).state, 'none');
  const untested = turnVerification([shell('before', 'done'), change('c')]);
  assert.equal(untested.state, 'unverified');
  assert.equal(untested.checks.length, 0, 'commands before the change do not count');
  const failing = turnVerification([change('c'), shell('t', 'error', 'boom\nCommand exited with code 3')]);
  assert.deepEqual(failing.checks.map(c => c.exitCode), [3]);
  assert.equal(failing.state, 'unverified', 'a command alone never marks a turn verified');
  assert.equal(turnVerification([change('c'), shell('t', 'done'), verify('PASS')]).state, 'passed');
  assert.equal(turnVerification([change('c'), verify('FAIL')]).state, 'failed');
  assert.equal(turnVerification([verify('PASS'), change('c')]).state, 'unverified', 'a PASS before the last change is stale');
});

test('browser targets are limited to loopback pages and project files', () => {
  const project = join(tmpRoot, 'browser-project');
  assert.equal(browserTarget('http://127.0.0.1:5173/app', project).port, '5173');
  assert.equal(browserTarget('http://localhost/', project).hostname, 'localhost');
  assert.equal(browserTarget('index.html', project).protocol, 'file:');
  for (const bad of ['https://example.com/', 'http://192.168.1.2/', 'http://user:pw@127.0.0.1/', 'file:///C:/Windows/win.ini', '../outside.html', 'ftp://127.0.0.1/']) {
    assert.throws(() => browserTarget(bad, project), bad);
  }
});

test('code graph falls back to labelled text search and keeps call sites apart from definitions', async () => {
  const dir = mkdtempSync(join(tmpRoot, 'graph-'));
  try {
    writeFileSync(join(dir, 'a.ts'), 'export function helper(x: number) { return x + 1; }\nexport const main = () => helper(2);\n');
    writeFileSync(join(dir, 'a.test.ts'), "import { main } from './a';\nmain();\n");
    const callers = await graphFallback(dir, 'callers', 'helper');
    assert.match(callers, /定义位置：\n.*a\.ts:1/);
    assert.match(callers, /调用处[^\n]*\n.*a\.ts:2/);
    assert.match(await graphFallback(dir, 'affected', 'a.ts'), /a\.test\.ts/);
    assert.match(await graphFallback(dir, 'callees', 'helper'), /无法可靠/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('native tools are offered to desktop coding chats only and browser checks need an editable turn', () => {
  const ext = nativeToolsExtension();
  const ctx = (origin: string, access: 'read' | 'edit') => ({ conversation: { origin, project: tmpRoot, permission: 'ask' }, access: () => access, settings: { protectedRoots: [] }, runtime: join(tmpRoot, 'rt') }) as never;
  assert.deepEqual(ext.tools!(ctx('user', 'edit')).map(t => t.name), ['code_graph', 'read_document', 'browser_check']);
  assert.deepEqual(ext.tools!(ctx('user', 'read')).map(t => t.name), ['code_graph', 'read_document']);
  assert.equal(ext.tools!(ctx('assistant:app', 'edit')).length, 0);
  assert.equal(ext.tools!(ctx('bot:telegram', 'edit')).length, 0);
});

test('browser check reports console errors and blocks outbound requests from the page', async () => {
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end('<title>验收页</title><button onclick="console.error(\'clicked-error\')">提交</button><img src="https://example.com/x.png"><p>就绪</p>');
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const project = mkdtempSync(join(tmpRoot, 'bc-'));
    const tool = nativeToolsExtension().tools!({ conversation: { origin: 'user', project, permission: 'ask' }, access: () => 'edit', settings: { protectedRoots: [] }, runtime: join(project, 'rt') } as never).find(t => t.name === 'browser_check')!;
    const port = (server.address() as { port: number }).port;
    const result = await tool.execute('id', { url: `http://127.0.0.1:${port}/`, waitForText: '就绪', click: '提交', screenshot: true }, undefined as never, undefined as never, undefined as never) as { content: { type: string; text?: string }[]; details: Record<string, unknown> };
    const text = result.content[0]!.text!;
    if (result.details.available === false) return;
    assert.match(text, /标题：验收页 · HTTP 200/);
    assert.match(text, /控制台错误 1 条[\s\S]*clicked-error/);
    assert.match(text, /已拦截的外部请求 1 条[\s\S]*example\.com/);
    assert.equal(result.content[1]?.type, 'image');
    assert.equal(result.details.clean, false);
  } finally { server.close(); }
});

test('read_document converts a project spreadsheet through MarkItDown', async (t) => {
  const { markitdownHome } = await import('../../src/chat/native-tools.ts');
  if (!markitdownHome()) { t.skip('MarkItDown 未安装'); return; }
  const project = mkdtempSync(join(tmpRoot, 'doc-'));
  const file = join(project, 'stats.xlsx');
  execFileSync('E:/Must_System/Anaconda/python.exe', ['-c', `import sys; sys.path.insert(0, ${JSON.stringify(markitdownHome())}); import xlsxwriter; w = xlsxwriter.Workbook(${JSON.stringify(file)}); s = w.add_worksheet('里程'); s.write_row(0, 0, ['场景', '里程']); s.write_row(1, 0, ['高速', 128]); w.close()`]);
  const tool = nativeToolsExtension().tools!({ conversation: { origin: 'user', project, permission: 'ask' }, access: () => 'read', settings: { protectedRoots: [] }, runtime: join(project, 'rt') } as never).find(x => x.name === 'read_document')!;
  const result = await tool.execute('id', { path: 'stats.xlsx' }, undefined as never, undefined as never, undefined as never) as { content: { text: string }[]; details: Record<string, unknown> };
  assert.equal(result.details.engine, 'markitdown');
  assert.match(result.content[0]!.text, /\|\s*高速\s*\|\s*128\s*\|/);
  const outside = await tool.execute('id', { path: 'C:/Windows/win.ini' }, undefined as never, undefined as never, undefined as never) as { isError?: boolean };
  assert.equal(outside.isError, true);
});
