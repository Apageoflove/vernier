/** A6 characterization: locks the user-hooks-worker subprocess contract (stdin payload, stdout instruction, exit code). */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after } from 'node:test';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { requirementLedger } from '../../src/chat/requirements-ledger.ts';
import type { TurnBlock } from '../../src/chat/types.ts';
import type { FileChange } from '../../src/pi/progress.ts';
import { tmpRoot } from '../helpers/platform.ts';

const worker = fileURLToPath(new URL('../../src/chat/user-hooks-worker.ts', import.meta.url));
mkdirSync(tmpRoot, { recursive: true });
const temp = mkdtempSync(join(tmpRoot, 'user-hooks-worker-'));
after(() => rmSync(temp, { recursive: true, force: true }));

/** The exact environment shape runHooks() gives a builtin hook worker. */
const env = { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, ELECTRON_RUN_AS_NODE: '1' };

function run(payload: unknown) {
  const result = spawnSync(process.execPath, [worker], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
    env,
    cwd: temp,
    windowsHide: true,
    timeout: 20000,
  });
  assert.equal(result.error, undefined, String(result.error));
  return { code: result.status, stdout: result.stdout ?? '' };
}

const textBlock = (text: string): TurnBlock => ({ kind: 'text', id: 'text', text });
const tool = (name: string, over: Partial<Extract<TurnBlock, { kind: 'tool' }>> = {}): TurnBlock =>
  ({ kind: 'tool', id: `tool:${name}`, name, args: {}, status: 'done', result: '', startedAt: 't0', endedAt: 't1', ...over });
const card = (agentType: string, verdict?: 'PASS' | 'ISSUES' | 'BLOCKED' | 'FAIL', over: Partial<Extract<TurnBlock, { kind: 'subagent' }>> = {}): TurnBlock =>
  ({ kind: 'subagent', id: `card:${agentType}`, agentId: agentType, agentType, description: '', status: 'completed',
     summary: '', modelId: null, childTurns: [], ...(verdict ? { verdict } : {}), ...over });
const changeBlock = (path: string, over: Partial<FileChange> = {}): TurnBlock =>
  ({ kind: 'change', id: `change:${path}`, change: { path, line: 1, before: '', after: '', truncated: false, ...over } });

const MISSING_EVIDENCE = '本轮缺少实跑证据。请执行与任务相关的检查，或如实说明尚未验证。';
const completion = (blocks: TurnBlock[]) => run({ builtin: 'completion-gate', blocks, database: '', conversationId: 'c' });
const verify = (blocks: TurnBlock[]) => run({ builtin: 'verify-gate', blocks, database: '', conversationId: 'c' });

/** A database shaped like the chat store, optionally holding requirements for conversation "c". */
function ledgerDb(name: string, texts: string[] = []) {
  const file = join(temp, `${name}.sqlite`);
  const db = new DatabaseSync(file);
  try {
    db.exec(`CREATE TABLE conversations(id TEXT); CREATE TABLE turns(id TEXT, json TEXT, conversation_id TEXT, started_at TEXT);
      INSERT INTO conversations VALUES('c'); INSERT INTO turns VALUES('t','{}','c','1')`);
    const ledger = requirementLedger(db);
    for (const text of texts) ledger.add('c', null, 'm', text);
  } finally { db.close(); }
  return file;
}

test('completion-gate blocks a pass claim that has no execution evidence', () => {
  const result = completion([textBlock('测试全部通过')]);
  assert.equal(result.code, 2);
  assert.equal(result.stdout, MISSING_EVIDENCE);
});

test('completion-gate blocks a pass claim with no blocks at all', () => {
  assert.deepEqual(completion([]), { code: 2, stdout: MISSING_EVIDENCE });
});

test('completion-gate allows a pass claim backed by a finished shell command', () => {
  for (const name of ['bash', 'powershell', 'shell']) {
    assert.deepEqual(completion([textBlock('All tests passed.'), tool(name)]), { code: 0, stdout: '' }, name);
  }
});

test('completion-gate rejects non-shell evidence once checks are claimed', () => {
  for (const name of ['read', 'write', 'edit', 'grep', 'ls', 'find', 'apply_patch']) {
    assert.deepEqual(completion([textBlock('测试通过'), tool(name)]), { code: 2, stdout: MISSING_EVIDENCE }, name);
  }
});

test('completion-gate accepts the same non-shell evidence when no checks are claimed', () => {
  for (const name of ['read', 'write', 'edit', 'grep', 'ls', 'find', 'apply_patch']) {
    assert.deepEqual(completion([textBlock('已完成'), tool(name)]), { code: 0, stdout: '' }, name);
  }
});

test('completion-gate reads only the last text block', () => {
  const blocks = [textBlock('测试通过'), tool('bash'), textBlock('继续处理')];
  assert.deepEqual(completion(blocks), { code: 0, stdout: '' });
});

test('completion-gate treats an errored or unfinished command as no evidence', () => {
  for (const over of [{ status: 'error' as const }, { status: 'running' as const }, { status: 'denied' as const }, { endedAt: null }]) {
    assert.deepEqual(completion([textBlock('测试通过'), tool('bash', over)]), { code: 2, stdout: MISSING_EVIDENCE }, JSON.stringify(over));
  }
});

test('completion-gate accepts a completed verify PASS and rejects other verdicts', () => {
  assert.deepEqual(completion([textBlock('测试通过'), card('verify', 'PASS')]), { code: 0, stdout: '' });
  for (const verdict of ['ISSUES', 'BLOCKED', 'FAIL'] as const) {
    assert.deepEqual(completion([textBlock('测试通过'), card('verify', verdict)]), { code: 2, stdout: MISSING_EVIDENCE }, verdict);
  }
  assert.deepEqual(completion([textBlock('测试通过'), card('verify', 'PASS', { status: 'running' })]), { code: 2, stdout: MISSING_EVIDENCE });
  assert.deepEqual(completion([textBlock('测试通过'), card('review', 'PASS')]), { code: 2, stdout: MISSING_EVIDENCE });
});

test('verify-gate stays silent for a turn with no changes', () => {
  assert.deepEqual(verify([]), { code: 0, stdout: '' });
  assert.deepEqual(verify([textBlock('已完成'), tool('bash')]), { code: 0, stdout: '' });
});

test('verify-gate asks for verify when three files changed and nothing was verified', () => {
  const result = verify([changeBlock('a.ts'), changeBlock('b.ts'), changeBlock('c.ts')]);
  assert.equal(result.code, 2);
  assert.match(result.stdout, /^【系统检查：未验证】本轮改动了 3 个文件、约 0 行：/);
  assert.ok(result.stdout.includes('- a.ts\n- b.ts\n- c.ts'), result.stdout);
  assert.ok(result.stdout.includes('subagent_type: "verify"'), result.stdout);
  assert.ok(!result.stdout.includes('subagent_type: "review"'), 'no review requirement below the line threshold');
  assert.ok(result.stdout.endsWith('这条提示每轮只出现一次。'), result.stdout);
});

test('verify-gate closes once a verify PASS follows the last change', () => {
  assert.deepEqual(verify([changeBlock('a.ts'), changeBlock('b.ts'), changeBlock('c.ts'), card('verify', 'PASS')]), { code: 0, stdout: '' });
});

test('verify-gate ignores a verify PASS that predates the last change', () => {
  const result = verify([card('verify', 'PASS'), changeBlock('a.ts'), changeBlock('b.ts'), changeBlock('c.ts')]);
  assert.equal(result.code, 2);
  assert.match(result.stdout, /^【系统检查：未验证】/);
});

test('verify-gate keeps a security path open until review also passes', () => {
  const blocks = [changeBlock('src/permissions.ts'), card('verify', 'PASS')];
  const open = verify(blocks);
  assert.equal(open.code, 2);
  assert.match(open.stdout, /^【系统检查：未验证】本轮改动了 1 个文件、约 0 行，涉及权限\/安全逻辑：/);
  assert.ok(open.stdout.includes('subagent_type: "review"'), open.stdout);
  assert.ok(!open.stdout.includes('subagent_type: "verify"'), 'verify already passed');
  assert.deepEqual(verify([...blocks, card('review', 'PASS')]), { code: 0, stdout: '' });
});

test('ledger-gate prints the open requirement prompt and exits 2', () => {
  const database = ledgerDb('open', ['修复登录', '补充测试']);
  const result = run({ builtin: 'ledger-gate', blocks: [], database, conversationId: 'c' });
  assert.equal(result.code, 2);
  assert.match(result.stdout, /^<requirements>\n/);
  assert.match(result.stdout, /修复登录/);
  assert.match(result.stdout, /补充测试/);
  assert.ok(result.stdout.endsWith('Call ledger_update with specific evidence for completed items or a reason if blocked.'), result.stdout);
});

test('ledger-gate is silent when the conversation has no open requirements', () => {
  const database = ledgerDb('empty');
  assert.deepEqual(run({ builtin: 'ledger-gate', blocks: [], database, conversationId: 'c' }), { code: 0, stdout: '' });
  assert.deepEqual(run({ builtin: 'ledger-gate', blocks: [], database, conversationId: 'other' }), { code: 0, stdout: '' });
});

test('an unknown builtin falls through to the ledger path', () => {
  const database = ledgerDb('unknown', ['修复登录']);
  const result = run({ builtin: 'something-else', blocks: [], database, conversationId: 'c' });
  assert.equal(result.code, 2);
  assert.match(result.stdout, /^<requirements>\n/);
});

test('malformed stdin fails with exit code 1 and the error on stdout', () => {
  const result = run('not json');
  assert.equal(result.code, 1);
  assert.match(result.stdout, /JSON/i);
});

test('a database without the chat tables fails with exit code 1', () => {
  const database = join(temp, 'bare.sqlite');
  new DatabaseSync(database).close();
  const result = run({ builtin: 'ledger-gate', blocks: [], database, conversationId: 'c' });
  assert.equal(result.code, 1);
  assert.match(result.stdout, /no such table/i);
});
