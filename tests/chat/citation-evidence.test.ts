import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { reviewEvidence, turnSources } from '../../src/chat/citation-evidence.ts';

const origin='src/chat/bundled-skills/expert-delegation-evidence/SKILL.md';
const text=readFileSync(new URL('../../'+origin,import.meta.url),'utf8');
const source={id:origin,kind:'document' as const,text,origin};
const quote='复核子任务的产物、终态与实报用量。';
const citation={claim:quote,sourceId:origin,quote};
test('A phrase match never grants acceptance and is not a semantic verdict',()=>{
  const result=reviewEvidence([source],[citation,{...citation,sourceId:''},{...citation,quote:origin}]);
  assert.deepEqual(result.rows.map(r=>r.state),['quote_located','source_missing','quote_not_found']);
  assert.equal(result.mayAutoApprove,false);
  assert.equal(result.semanticVerdict,'not_assessed');
  assert.throws(()=>reviewEvidence([source,source],[citation]));
  assert.equal(reviewEvidence([{...source,withdrawn:true}],[citation]).rows[0].state,'retraction_notice');
  assert.equal(reviewEvidence([{...source,kind:'snippet'}],[citation]).rows[0].state,'review_required');
  assert.equal(reviewEvidence([source],[{...citation,claim:'不能'+quote}]).rows[0].state,'review_required');
  assert.equal(reviewEvidence([source],[{...citation,claim:quote+'100%'}]).rows[0].state,'review_required');
  assert.deepEqual(turnSources([]),[]);
});
