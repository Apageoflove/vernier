import { text } from 'node:stream/consumers';
import { DatabaseSync } from 'node:sqlite';
import { assessVerifyGate, claimsChecksPassed, hasExecutionEvidence, verifyGateInstruction } from './verify-gate.ts';

async function evaluate() {
  const { builtin, blocks, database, conversationId } = JSON.parse(await text(process.stdin));
  if (builtin === 'completion-gate') return hasExecutionEvidence(blocks, claimsChecksPassed(blocks.findLast((block: {kind: string}) => block.kind === 'text')?.text ?? '')) ? '' : '本轮缺少实跑证据。请执行与任务相关的检查，或如实说明尚未验证。';
  if (builtin === 'verify-gate') {
    const assessment = assessVerifyGate(blocks);
    return assessment.open ? verifyGateInstruction(assessment) : '';
  }
  const { requirementLedger, requirementPrompt } = await import('./requirements-ledger.ts');
  const db = new DatabaseSync(database, { timeout: 5000 });
  try { return requirementPrompt(requirementLedger(db).list(conversationId)); }
  finally { db.close(); }
}

try {
  const instruction = await evaluate();
  process.stdout.write(instruction);
  process.exitCode = instruction ? 2 : 0;
} catch (error) {
  process.stdout.write(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
