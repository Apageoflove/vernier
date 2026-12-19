import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { changePreview } from '../../src/pi/progress.ts';
import { assessVerifyGate } from '../../src/chat/verify-gate.ts';
import { tmpRoot } from '../helpers/platform.ts';

test('synthetic repository checks assertion edits through the review and verify gate', () => {
  mkdirSync(tmpRoot, {recursive: true});
  const cwd = mkdtempSync(join(tmpRoot, 'assertion-review-'));
  try {
    execFileSync('git', ['init', '--quiet'], {cwd});
    const path = join(cwd, 'value.test.mjs');
    const check = (before: string, after: string, expected: number[]) => {
      writeFileSync(path, before);
      const baseline = readFileSync(path, 'utf8');
      writeFileSync(path, after);
      const change = changePreview(path, baseline, readFileSync(path, 'utf8'));
      const block = {kind: 'change', id: 'edit', change} as const;
      const gate = assessVerifyGate([block]);
      assert.deepEqual(gate.testFindings.map(f => f.line), expected);
      assert.equal(gate.required, Boolean(expected.length));
      assert.equal(gate.reviewRequired, Boolean(expected.length));
      assert.equal(gate.open, Boolean(expected.length));
      if (expected.length) {
        const pass = (agentType: string) => ({kind: 'subagent' as const, id: agentType, agentId: agentType, agentType,
          description: '', summary: '', status: 'completed' as const, verdict: 'PASS' as const, modelId: null, childTurns: []});
        assert.equal(assessVerifyGate([block, pass('verify')]).open, true);
        assert.equal(assessVerifyGate([block, pass('review')]).open, true);
        assert.equal(assessVerifyGate([pass('review'), block, pass('verify')]).open, true);
        assert.equal(assessVerifyGate([block, pass('review'), pass('verify')]).open, false);
      }
      return change;
    };
    const call = 'assert.deepEqual(\n  value,\n  {\n    code: 200,\n    safe: true,\n    status: "ok",\n  },\n);';
    check(call, call.replace('    safe: true,\n', ''), [1]);
    check(call, 'assert.deepEqual(value, {code: 200, safe: true, status: "ok"});', []);
    const expect = 'expect(\n  value\n)\n  .not.toEqual(\n    "failed"\n  );';
    check(expect, expect.replace('.not.toEqual', '.toBeDefined').replace('    "failed"\n', ''), [1]);
    check(expect, 'expect(value).not.toEqual("failed");', []);
    const legacy = check(expect, '', [1]);
    delete legacy.assertionLines;
    const legacyGate = () => assessVerifyGate([{kind: 'change', id: 'old', change: legacy}]);
    assert.deepEqual(legacyGate().testFindings.map(f => f.line), [1]);
    delete legacy.patch;
    assert.deepEqual(legacyGate().testFindings.map(f => f.line), [1]);
    check('assert.equal(value, "ok");', "assert.equal(value, 'ok');", []);
    check('assert.equal(value, "a b");', 'assert.equal(value, "ab");', [1]);
    check('assert.deepEqual(value, [1,,]);', 'assert.deepEqual(value, [1,]);', [1]);
    for (const name of ['assertValid', 'assert_valid']) {
      const helper = `function ${name}(value) { return value; }\n`;
      const use = `${name}(\n  value\n);\n`;
      check(helper + use, helper, [2]);
      check(helper + use, helper + `${name}(value);\n`, []);
    }
    check('/*\nassertValid(fake);\n*/\nconst s = "expect(fake)";\nconst assertion = true;\n', '', []);
    check('assert.equal(value, 42);\nassert.equal(value, 42);\n', 'assert.equal(value, 42);\n', [2]);
  } finally { rmSync(cwd, {recursive: true, force: true}); }
});
