/** A6 characterization: locks current verify-gate semantics (claims, evidence, gate, notices, host verification). */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  GATE_FILE_THRESHOLD, GATE_REVIEW_LINE_THRESHOLD, VERIFY_GATE_NOTICE_ID,
  assessVerifyGate, claimsChecksPassed, claimsCompletion, hasExecutionEvidence,
  parseVerdict, turnVerification, verifyGateInstruction, verifyGateNotice,
} from '../../src/chat/verify-gate.ts';
import type { TurnBlock } from '../../src/chat/types.ts';
import type { FileChange } from '../../src/pi/progress.ts';

const change = (path: string, over: Partial<FileChange> = {}): FileChange =>
  ({ path, line: 1, before: '', after: '', truncated: false, ...over });
const changeBlock = (path: string, over: Partial<FileChange> = {}): TurnBlock =>
  ({ kind: 'change', id: `change:${path}`, change: change(path, over) });
const tool = (name: string, over: Partial<Extract<TurnBlock, { kind: 'tool' }>> = {}): TurnBlock =>
  ({ kind: 'tool', id: `tool:${name}`, name, args: {}, status: 'done', result: '', startedAt: 't0', endedAt: 't1', ...over });
const card = (agentType: string, verdict?: 'PASS' | 'ISSUES' | 'BLOCKED' | 'FAIL', over: Partial<Extract<TurnBlock, { kind: 'subagent' }>> = {}): TurnBlock =>
  ({ kind: 'subagent', id: `card:${agentType}`, agentId: agentType, agentType, description: '', status: 'completed',
     summary: '', modelId: null, childTurns: [], ...(verdict ? { verdict } : {}), ...over });
const textBlock = (value: string): TurnBlock => ({ kind: 'text', id: 'text', text: value });

test('gate constants and notice id are stable', () => {
  assert.equal(GATE_FILE_THRESHOLD, 3);
  assert.equal(GATE_REVIEW_LINE_THRESHOLD, 100);
  assert.equal(VERIFY_GATE_NOTICE_ID, 'notice:verify-gate');
});

test('claimsChecksPassed recognizes Chinese and English pass claims', () => {
  for (const value of ['测试通过', '检查已通过', '验收全部通过', '测试均已通过', 'all tests passed', 'checks have all passed']) {
    assert.equal(claimsChecksPassed(value), true, value);
  }
});

test('claimsChecksPassed strips negated pass claims before deciding', () => {
  for (const value of ['no tests passed', 'zero tests passed', 'not all tests passed', 'not all of the checks passed']) {
    assert.equal(claimsChecksPassed(value), false, value);
  }
});

test('claimsChecksPassed is false for unrelated text', () => {
  for (const value of ['', '我改了三个文件', 'tests are running', '测试失败了']) {
    assert.equal(claimsChecksPassed(value), false, value);
  }
});

test('claimsCompletion accepts completion claims, including a pass claim', () => {
  for (const value of ['已完成', '已经完成', '完成了', '都做完', '全部完成', '完成。', 'done', 'completed', 'all set', 'finished', '测试通过']) {
    assert.equal(claimsCompletion(value), true, value);
  }
});

test('claimsCompletion strips negated completion claims before deciding', () => {
  for (const value of ['尚未完成', '还没完成', '并未完成', '没有完成', '未能完成', '未完成', '待完成', 'not done', 'not yet completed', 'never finished', 'almost done']) {
    assert.equal(claimsCompletion(value), false, value);
  }
});

test('hasExecutionEvidence accepts completed execution tools', () => {
  for (const name of ['bash', 'shell', 'powershell', 'read', 'grep', 'find', 'ls', 'write', 'edit', 'apply_patch']) {
    assert.equal(hasExecutionEvidence([tool(name)]), true, name);
  }
});

test('hasExecutionEvidence rejects unfinished, errored, or non-execution tools', () => {
  assert.equal(hasExecutionEvidence([tool('bash', { status: 'running' })]), false);
  assert.equal(hasExecutionEvidence([tool('bash', { status: 'error' })]), false);
  assert.equal(hasExecutionEvidence([tool('bash', { status: 'denied' })]), false);
  assert.equal(hasExecutionEvidence([tool('bash', { endedAt: null })]), false);
  assert.equal(hasExecutionEvidence([tool('todo_write')]), false);
  assert.equal(hasExecutionEvidence([]), false);
});

test('hasExecutionEvidence accepts a completed verify subagent with PASS', () => {
  assert.equal(hasExecutionEvidence([card('verify', 'PASS')]), true);
  assert.equal(hasExecutionEvidence([card('verify', 'FAIL')]), false);
  assert.equal(hasExecutionEvidence([card('verify', undefined)]), false);
  assert.equal(hasExecutionEvidence([card('review', 'PASS')]), false);
  assert.equal(hasExecutionEvidence([card('verify', 'PASS', { status: 'running' })]), false);
});

test('when checks are claimed, only shell-class tools count as evidence', () => {
  assert.equal(hasExecutionEvidence([tool('read')], true), false);
  assert.equal(hasExecutionEvidence([tool('edit')], true), false);
  assert.equal(hasExecutionEvidence([tool('bash')], true), true);
  assert.equal(hasExecutionEvidence([tool('powershell')], true), true);
  assert.equal(hasExecutionEvidence([tool('shell')], true), true);
  // A verify subagent still counts when checks are claimed.
  assert.equal(hasExecutionEvidence([card('verify', 'PASS')], true), true);
});

test('parseVerdict reads the first RESULT or VERDICT line within the first 40 lines', () => {
  assert.equal(parseVerdict('RESULT: PASS'), 'PASS');
  assert.equal(parseVerdict('VERDICT: issues'), 'ISSUES');
  assert.equal(parseVerdict('**RESULT:** FAIL'), 'FAIL');
  assert.equal(parseVerdict('  - VERDICT: BLOCKED'), 'BLOCKED');
  assert.equal(parseVerdict('noise\nRESULT：PASS'), 'PASS');
  assert.equal(parseVerdict('RESULT: PASS\nVERDICT: FAIL'), 'PASS');
  assert.equal(parseVerdict('RESULT: unknown-thing'), undefined);
  assert.equal(parseVerdict('no verdict here'), undefined);
});

test('parseVerdict ignores verdict lines after the first 40 lines', () => {
  const late = `${Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n')}\nRESULT: PASS`;
  assert.equal(parseVerdict(late), undefined);
  const within = `${Array.from({ length: 39 }, (_, i) => `line ${i}`).join('\n')}\nRESULT: PASS`;
  assert.equal(parseVerdict(within), 'PASS');
});

test('the gate stays closed when there are no changes', () => {
  const gate = assessVerifyGate([]);
  assert.deepEqual(gate.changedFiles, []);
  assert.equal(gate.changedLines, 0);
  assert.equal(gate.required, false);
  assert.equal(gate.reviewRequired, false);
  assert.equal(gate.open, false);
});

test('the gate opens at three changed files', () => {
  const gate = assessVerifyGate([changeBlock('a.ts'), changeBlock('b.ts'), changeBlock('c.ts')]);
  assert.equal(gate.changedFiles.length, 3);
  assert.equal(gate.required, true);
  assert.equal(gate.verified, false);
  assert.equal(gate.open, true);
  const below = assessVerifyGate([changeBlock('a.ts'), changeBlock('b.ts')]);
  assert.equal(below.required, false);
  assert.equal(below.open, false);
});

test('the gate opens for a single sensitive path and records its kind', () => {
  const cases: Array<[string, 'interface' | 'persisted' | 'security']> = [
    ['src/chat/types.ts', 'interface'],
    ['src/chat/index.ts', 'interface'],
    ['api/openapi.json', 'interface'],
    ['db/migrations/001_init.sql', 'persisted'],
    ['src/chat/store.ts', 'persisted'],
    ['src/chat/permissions.ts', 'security'],
    ['src/security/policy.ts', 'security'],
  ];
  for (const [path, kind] of cases) {
    const gate = assessVerifyGate([changeBlock(path)]);
    assert.equal(gate.required, true, path);
    assert.deepEqual(gate.sensitive, [{ path, kind }], path);
  }
});

test('an ordinary path is not sensitive', () => {
  const gate = assessVerifyGate([changeBlock('src/chat/engine-retry.ts')]);
  assert.deepEqual(gate.sensitive, []);
  assert.equal(gate.required, false);
});

test('security-sensitive paths additionally require review', () => {
  const gate = assessVerifyGate([changeBlock('src/chat/permissions.ts')]);
  assert.equal(gate.required, true);
  assert.equal(gate.reviewRequired, true);
  // An interface-only change does not require review on its own.
  const iface = assessVerifyGate([changeBlock('src/chat/types.ts')]);
  assert.equal(iface.required, true);
  assert.equal(iface.reviewRequired, false);
});

test('review is required once changed lines reach the threshold, but only when the gate is already required', () => {
  const patch = (lines: number) => Array.from({ length: lines }, (_, i) => `+line ${i}`).join('\n');
  // A single ordinary file is not enough to make the gate required, so the line threshold is moot.
  const single = assessVerifyGate([changeBlock('src/chat/a.ts', { patch: patch(GATE_REVIEW_LINE_THRESHOLD) })]);
  assert.equal(single.changedLines, GATE_REVIEW_LINE_THRESHOLD);
  assert.equal(single.required, false);
  assert.equal(single.reviewRequired, false);

  // Three files make it required; 100 total lines then also require review.
  const at = assessVerifyGate([
    changeBlock('a.ts', { patch: patch(34) }), changeBlock('b.ts', { patch: patch(33) }), changeBlock('c.ts', { patch: patch(33) }),
  ]);
  assert.equal(at.changedLines, GATE_REVIEW_LINE_THRESHOLD);
  assert.equal(at.required, true);
  assert.equal(at.reviewRequired, true);

  const below = assessVerifyGate([
    changeBlock('a.ts', { patch: patch(34) }), changeBlock('b.ts', { patch: patch(33) }), changeBlock('c.ts', { patch: patch(32) }),
  ]);
  assert.equal(below.changedLines, GATE_REVIEW_LINE_THRESHOLD - 1);
  assert.equal(below.required, true);
  assert.equal(below.reviewRequired, false);
});

test('changed lines fall back to before+after lengths when no patch is stored', () => {
  const gate = assessVerifyGate([changeBlock('src/chat/a.ts', { before: 'a\nb', after: 'c\nd\ne' })]);
  assert.equal(gate.changedLines, 5);
});

test('patch line counting ignores the +++ and --- file headers', () => {
  const patch = '--- a/file.ts\n+++ b/file.ts\n+added\n-removed\n context';
  const gate = assessVerifyGate([changeBlock('src/chat/a.ts', { patch })]);
  assert.equal(gate.changedLines, 2);
});

test('reverted changes are ignored entirely', () => {
  const gate = assessVerifyGate([
    changeBlock('src/chat/a.ts', { reverted: true }),
    changeBlock('src/chat/b.ts', { reverted: true }),
    changeBlock('src/chat/c.ts', { reverted: true }),
  ]);
  assert.deepEqual(gate.changedFiles, []);
  assert.equal(gate.required, false);
  assert.equal(gate.open, false);
});

test('verify only counts when it ran after the last change', () => {
  // verify after the last change: satisfied.
  const after = assessVerifyGate([changeBlock('a.ts'), changeBlock('b.ts'), changeBlock('c.ts'), card('verify', 'PASS')]);
  assert.equal(after.verified, true);
  assert.equal(after.open, false);

  // verify before the last change: not satisfied.
  const before = assessVerifyGate([card('verify', 'PASS'), changeBlock('a.ts'), changeBlock('b.ts'), changeBlock('c.ts')]);
  assert.equal(before.verified, false);
  assert.equal(before.open, true);
});

test('a non-PASS or incomplete verify card does not satisfy the gate', () => {
  const base = [changeBlock('a.ts'), changeBlock('b.ts'), changeBlock('c.ts')];
  assert.equal(assessVerifyGate([...base, card('verify', 'FAIL')]).verified, false);
  assert.equal(assessVerifyGate([...base, card('verify', 'ISSUES')]).verified, false);
  assert.equal(assessVerifyGate([...base, card('verify', undefined)]).verified, false);
  assert.equal(assessVerifyGate([...base, card('verify', 'PASS', { status: 'running' })]).verified, false);
  assert.equal(assessVerifyGate([...base, card('review', 'PASS')]).verified, false);
});

test('the verify agent type is matched case-insensitively', () => {
  const gate = assessVerifyGate([changeBlock('a.ts'), changeBlock('b.ts'), changeBlock('c.ts'), card('Verify', 'PASS')]);
  assert.equal(gate.verified, true);
});

test('review must pass after the last change when there are test findings', () => {
  const testPath = 'tests/chat/thing.test.ts';
  const patch = '@@ -1,1 +1,1 @@\n-assert.equal(a, 1);\n+assert.equal(a, 2);\n';
  const base = [changeBlock(testPath, { patch })];
  const withFinding = assessVerifyGate(base);
  assert.equal(withFinding.testFindings.length > 0, true);
  assert.equal(withFinding.required, true);
  assert.equal(withFinding.reviewRequired, true);

  // verify PASS after the change, but review ran before it: still open.
  const reviewFirst = assessVerifyGate([card('review', 'PASS'), ...base, card('verify', 'PASS')]);
  assert.equal(reviewFirst.verified, true);
  assert.equal(reviewFirst.reviewed, false);
  assert.equal(reviewFirst.open, true);

  const bothAfter = assessVerifyGate([...base, card('review', 'PASS'), card('verify', 'PASS')]);
  assert.equal(bothAfter.reviewed, true);
  assert.equal(bothAfter.open, false);
});

test('without test findings a review from anywhere satisfies the review requirement', () => {
  const base = [changeBlock('src/chat/permissions.ts')];
  const gate = assessVerifyGate([card('review', 'PASS'), ...base, card('verify', 'PASS')]);
  assert.equal(gate.reviewRequired, true);
  assert.equal(gate.reviewed, true);
  assert.equal(gate.open, false);
});

test('without test findings a review card satisfies the requirement regardless of verdict', () => {
  // The review requirement is only gated on test findings; with none, any completed review card counts.
  const base = [changeBlock('src/chat/permissions.ts')];
  assert.equal(assessVerifyGate([...base, card('review', 'PASS'), card('verify', 'PASS')]).reviewed, true);
  assert.equal(assessVerifyGate([...base, card('review', 'ISSUES'), card('verify', 'PASS')]).reviewed, true);
  assert.equal(assessVerifyGate([...base, card('review', undefined), card('verify', 'PASS')]).reviewed, true);
  assert.equal(assessVerifyGate([...base, card('review', undefined), card('verify', 'PASS')]).open, false);
});

test('with test findings a review card must be PASS and run after the last change', () => {
  const base = [changeBlock('tests/chat/thing.test.ts', { patch: '@@ -1,1 +1,1 @@\n-assert.equal(a, 1);\n+assert.equal(a, 2);\n' })];
  assert.equal(assessVerifyGate([...base, card('review', 'PASS'), card('verify', 'PASS')]).reviewed, true);
  // ISSUES after the last change does not satisfy review when there are test findings.
  assert.equal(assessVerifyGate([...base, card('review', 'ISSUES'), card('verify', 'PASS')]).reviewed, false);
  assert.equal(assessVerifyGate([...base, card('review', undefined), card('verify', 'PASS')]).reviewed, false);
  // Nor does a PASS review from before the change.
  assert.equal(assessVerifyGate([card('review', 'PASS'), ...base, card('verify', 'PASS')]).reviewed, false);
});

test('a re-edited file collapses to one entry, and a single ordinary file never opens the gate', () => {
  // The map keyed by path collapses both edits to one entry, so the gate is not required.
  const gate = assessVerifyGate([changeBlock('src/chat/a.ts'), card('verify', 'PASS'), changeBlock('src/chat/a.ts')]);
  assert.deepEqual(gate.changedFiles, ['src/chat/a.ts']);
  assert.equal(gate.required, false);
  // verify ran before the last edit, so it is not counted as verified...
  assert.equal(gate.verified, false);
  // ...but the gate is closed because nothing made it required.
  assert.equal(gate.open, false);
});

test('a re-edited sensitive file keeps the gate open until verify and review follow the latest edit', () => {
  // verify ran before the last edit, so it is not counted as verified.
  const between = assessVerifyGate([changeBlock('src/chat/permissions.ts'), card('verify', 'PASS'), changeBlock('src/chat/permissions.ts')]);
  assert.equal(between.required, true);
  assert.equal(between.verified, false);
  assert.equal(between.open, true);

  // verify after the latest edit satisfies verify, but a security path still needs review.
  const verifyOnly = assessVerifyGate([changeBlock('src/chat/permissions.ts'), changeBlock('src/chat/permissions.ts'), card('verify', 'PASS')]);
  assert.equal(verifyOnly.verified, true);
  assert.equal(verifyOnly.reviewRequired, true);
  assert.equal(verifyOnly.reviewed, false);
  assert.equal(verifyOnly.open, true);

  const both = assessVerifyGate([changeBlock('src/chat/permissions.ts'), changeBlock('src/chat/permissions.ts'), card('verify', 'PASS'), card('review', 'PASS')]);
  assert.equal(both.open, false);
});

test('verifyGateInstruction asks for verify when it has not passed', () => {
  const gate = assessVerifyGate([changeBlock('a.ts'), changeBlock('b.ts'), changeBlock('c.ts')]);
  const instruction = verifyGateInstruction(gate);
  assert.match(instruction, /【系统检查：未验证】/);
  assert.match(instruction, /改动了 3 个文件/);
  assert.match(instruction, /subagent_type: "verify"/);
  assert.match(instruction, /这条提示每轮只出现一次。/);
});

test('verifyGateInstruction asks for review only when review is required and missing', () => {
  const open = assessVerifyGate([changeBlock('src/chat/permissions.ts')]);
  const instruction = verifyGateInstruction(open);
  assert.match(instruction, /subagent_type: "review"/);

  const verifiedOnly = assessVerifyGate([changeBlock('src/chat/permissions.ts'), card('verify', 'PASS')]);
  const narrowed = verifyGateInstruction(verifiedOnly);
  assert.doesNotMatch(narrowed, /subagent_type: "verify"/);
  assert.match(narrowed, /subagent_type: "review"/);
});

test('verifyGateInstruction lists test findings and truncates long lists', () => {
  const patch = (line: number) => `@@ -${line},1 +${line},1 @@\n-assert.equal(a, 1);\n+assert.equal(a, 2);\n`;
  const blocks = Array.from({ length: 14 }, (_, i) => changeBlock(`tests/chat/t${i}.test.ts`, { patch: patch(1) }));
  const gate = assessVerifyGate(blocks);
  assert.equal(gate.testFindings.length > 12, true);
  const instruction = verifyGateInstruction(gate);
  assert.match(instruction, /另有 \d+ 处需要复核/);
  assert.match(instruction, /逐文件核对上述测试变更/);
});

test('verifyGateNotice reports the closed gate as verified', () => {
  const gate = assessVerifyGate([changeBlock('a.ts'), changeBlock('b.ts'), changeBlock('c.ts'), card('verify', 'PASS')]);
  assert.equal(gate.open, false);
  assert.match(verifyGateNotice(gate, 'final'), /^已验证：verify 返回 PASS/);
  assert.match(verifyGateNotice(gate, 'requested'), /^已验证：verify 返回 PASS/);
});

test('verifyGateNotice distinguishes the requested, unverified, and review-pending phases', () => {
  const base = [changeBlock('a.ts'), changeBlock('b.ts'), changeBlock('c.ts')];
  const open = assessVerifyGate(base);
  assert.match(verifyGateNotice(open, 'requested'), /未验证：.*已要求模型运行 verify/);
  assert.match(verifyGateNotice(open, 'final'), /未验证：.*verify 没有返回 PASS/);

  const verified = assessVerifyGate([changeBlock('src/chat/permissions.ts'), card('verify', 'PASS')]);
  assert.equal(verified.open, true);
  assert.match(verifyGateNotice(verified, 'final'), /verify 已 PASS，但 review 尚未通过复核/);
});

test('turnVerification reports none when the turn changed nothing', () => {
  const state = turnVerification([tool('bash', { args: { command: 'npm test' } })]);
  assert.equal(state.state, 'none');
  assert.equal(state.checks.length, 1);
  assert.deepEqual(state.checks[0], { toolId: 'tool:bash', command: 'npm test', exitCode: 0 });
});

test('turnVerification only records bash and powershell run after the last change', () => {
  const blocks: TurnBlock[] = [
    tool('bash', { id: 'early', args: { command: 'before change' } }),
    changeBlock('src/chat/a.ts'),
    tool('bash', { id: 'after', args: { command: 'after change' } }),
    tool('powershell', { id: 'ps', args: { command: 'Get-Item' } }),
    tool('read', { id: 'read', args: { command: 'ignored' } }),
  ];
  const state = turnVerification(blocks);
  assert.deepEqual(state.checks.map(c => c.toolId), ['after', 'ps']);
  assert.equal(state.state, 'unverified');
});

test('turnVerification skips running, denied, and command-less tool blocks', () => {
  const blocks: TurnBlock[] = [
    changeBlock('src/chat/a.ts'),
    tool('bash', { id: 'running', status: 'running', args: { command: 'x' } }),
    tool('bash', { id: 'denied', status: 'denied', args: { command: 'y' } }),
    tool('bash', { id: 'nocmd', args: {} }),
    tool('bash', { id: 'notstring', args: { command: 42 } }),
  ];
  assert.deepEqual(turnVerification(blocks).checks, []);
});

test('turnVerification derives the exit code from the tool result', () => {
  const blocks: TurnBlock[] = [
    changeBlock('src/chat/a.ts'),
    tool('bash', { id: 'failed', status: 'error', result: 'Command exited with code 3', args: { command: 'npm test' } }),
    tool('bash', { id: 'unknown', status: 'error', result: 'no code here', args: { command: 'npm run x' } }),
  ];
  const state = turnVerification(blocks);
  assert.deepEqual(state.checks.map(c => c.exitCode), [3, null]);
});

test('turnVerification truncates the recorded command to 500 characters', () => {
  const command = 'x'.repeat(600);
  const state = turnVerification([changeBlock('src/chat/a.ts'), tool('bash', { id: 'long', args: { command } })]);
  assert.equal(state.checks[0]!.command.length, 500);
});

test('turnVerification state comes from a verify verdict after the last change', () => {
  const base = [changeBlock('src/chat/a.ts')];
  assert.equal(turnVerification([...base, card('verify', 'PASS')]).state, 'passed');
  assert.equal(turnVerification([...base, card('verify', 'FAIL')]).state, 'failed');
  assert.equal(turnVerification([...base, card('verify', 'ISSUES')]).state, 'unverified');
  assert.equal(turnVerification([...base]).state, 'unverified');
  // A verify verdict from before the last change does not count.
  assert.equal(turnVerification([card('verify', 'PASS'), ...base]).state, 'unverified');
});

test('turnVerification prefers PASS over FAIL when both appear after the last change', () => {
  const state = turnVerification([changeBlock('src/chat/a.ts'), card('verify', 'FAIL'), card('verify', 'PASS')]);
  assert.equal(state.state, 'passed');
});

test('text blocks do not affect the gate assessment', () => {
  const gate = assessVerifyGate([textBlock('测试通过'), textBlock('已完成')]);
  assert.equal(gate.required, false);
  assert.equal(gate.open, false);
});

test('definitions inside answers and legal enum values do not request an execution retry',()=>{
  const definition='**"全部做完"的范围**取的是四件事（过桥、烧水、洗漱、灌热水袋）全部完成，热水袋灌好即睡。';
  assert.equal(claimsCompletion(definition,true),false);
  assert.equal(claimsCompletion('合法状态：completed'),false);
  for(const claim of ['修复任务全部完成','本轮测试全部通过。','Done.','已完成','全部完成']){
    assert.equal(claimsCompletion(definition+'\n'+claim,true),true);
  }
});
