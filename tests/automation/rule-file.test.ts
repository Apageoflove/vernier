import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { automationRuleFile, RuleConflict } from '../../src/host/automation-rule-file.ts';
import { tmpRoot } from '../helpers/platform.ts';

const draft = (id: string, enabled = true) => ({ id, enabled,
  trigger: { source: 'local', type: 'test', equals: { ready: true } },
  target: { project: 'project-1', role: 'explorer', tier: 'T1', prompt: 'Read current state.' },
  coalesceSeconds: 30, approvalActions: [], hopLimit: 2 });

test('rules are previewable without writes and replacement compares version and hash', t => {
  const dir = mkdtempSync(join(tmpRoot, 'm5-rules-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'rules.json');
  const rules = automationRuleFile(path);
  const first = rules.prepare('first', null, draft('first'));
  assert.equal(first.next.version, 1);
  assert.deepEqual(readdirSync(dir), []);
  assert.throws(() => rules.replace('first', null, draft('first', false), first.next.hash, first.fingerprint), RuleConflict);
  assert.deepEqual(readdirSync(dir), []);
  const initial = rules.replace('first', null, draft('first'), first.next.hash, first.fingerprint);
  const other = rules.prepare('second', null, draft('second'));
  rules.replace('second', null, draft('second'), other.next.hash, other.fingerprint);
  const changed = rules.prepare('first', initial, draft('first', false));
  assert.equal(changed.next.version, 2);
  assert.equal(rules.replace('first', initial, draft('first', false), changed.next.hash, changed.fingerprint).version, 2);
  const bytes = readFileSync(path);
  assert.throws(() => rules.replace('first', initial, draft('first'), first.next.hash, first.fingerprint), RuleConflict);
  assert.throws(() => rules.prepare('second', { version: 1, hash: first.next.hash }, draft('second')), RuleConflict);
  assert.deepEqual(readFileSync(path), bytes);
  assert.deepEqual(readdirSync(dir), ['rules.json']);
  assert.deepEqual(automationRuleFile(path).list().map(rule => [rule.id, rule.version, rule.enabled]), [['first', 2, false], ['second', 1, true]]);
});

test('a byte-level external edit invalidates a reviewed save even if the rule is semantically unchanged', t => {
  const dir = mkdtempSync(join(tmpRoot, 'm5-rules-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'rules.json');
  const rules = automationRuleFile(path);
  const first = rules.prepare('first', null, draft('first'));
  const saved = rules.replace('first', null, draft('first'), first.next.hash, first.fingerprint);
  const preview = rules.prepare('first', saved, draft('first', false));
  const edited = `${readFileSync(path, 'utf8')}\n`;
  writeFileSync(path, edited);
  assert.throws(() => rules.replace('first', saved, draft('first', false), preview.next.hash, preview.fingerprint), /changed after preview/);
  assert.equal(readFileSync(path, 'utf8'), edited);
});
