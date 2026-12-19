/** Verify trigger-bound skill selection and the fixed guidance bundle. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { selectSkills, hostGuidance, type SkillName } from '../../src/profile/skills.ts';

const allSkills: SkillName[] = [
  'brainstorming',
  'writing-plans',
  'test-driven-development',
  'systematic-debugging',
  'coding-quality-gates',
  'verification-before-completion',
  'frontend-design',
  'feature-pipeline',
  'personal-context',
];

test('plain read tasks keep the core guidance and select no skill', () => {
  const result = selectSkills({ kind: 'read' });
  assert.deepEqual(result.skills, []);
  assert.deepEqual(result.guidance.core, hostGuidance());
  assert.deepEqual(result.guidance.skills, {});
  assert.equal(result.mode, 'advisory');
  assert.equal(hostGuidance().length, 5);
  assert.ok(hostGuidance().some((line) => line.includes('主控必须亲自重读')));
  assert.ok(!hostGuidance().join('\n').includes('示例用户'));
});

test('selects every skill only from its explicit trigger', () => {
  assert.deepEqual(selectSkills({ kind: 'small' }).skills, []);
  assert.deepEqual(selectSkills({ kind: 'small', design: true }).skills, ['brainstorming']);
  assert.deepEqual(selectSkills({ kind: 'large' }).skills, ['writing-plans']);
  assert.deepEqual(selectSkills({ kind: 'small', behavior: true }).skills, ['test-driven-development']);
  assert.deepEqual(selectSkills({ kind: 'read', behavior: true }).skills, []);
  assert.deepEqual(selectSkills({ kind: 'read', failed: true }).skills, ['systematic-debugging']);
  assert.deepEqual(selectSkills({ kind: 'read', engineering: true }).skills, ['coding-quality-gates']);
  assert.deepEqual(selectSkills({ kind: 'read', deliverable: true }).skills, ['verification-before-completion']);
  assert.deepEqual(selectSkills({ kind: 'read', visual: true }).skills, ['frontend-design']);
  assert.deepEqual(selectSkills({ kind: 'read', personal: true }).skills, ['personal-context']);
  assert.deepEqual(selectSkills({ kind: 'large', engineering: true }).skills, [
    'writing-plans',
    'coding-quality-gates',
    'feature-pipeline',
  ]);
});

test('guidance pairs the core with one short explanation for every selected skill', () => {
  const result = selectSkills({
    kind: 'large',
    design: true,
    behavior: true,
    failed: true,
    engineering: true,
    visual: true,
    personal: true,
    deliverable: true,
  });
  assert.deepEqual(result.skills, allSkills);
  assert.deepEqual(Object.keys(result.guidance.skills).sort(), [...allSkills].sort());
  for (const skill of allSkills) {
    assert.ok(result.guidance.skills[skill]?.length, 'missing guidance for ' + skill);
  }
});

test('fails closed on malformed intents and rejects unsupported flag names', () => {
  for (const intent of [null, {}, { kind: 'write' }, 'small', { kind: 'read', unknown: true }]) {
    assert.throws(() => selectSkills(intent as never), /intent|kind|flag/i);
  }
});
