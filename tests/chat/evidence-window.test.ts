import test from 'node:test';
import assert from 'node:assert/strict';
import { createSemanticMemoryAdapter, type MemoryCandidate } from '../../src/chat/memory-retrieval.ts';
import { supportsAnswer } from '../../src/chat/answer-evidence.ts';

const notes = (bodies: string[]): MemoryCandidate[] => bodies.map((body,i)=>({
  scope:'project', id:String(i), readText:()=>body,
}));
const vectors = {id:'offline', dimensions:2, minSimilarity:0.8,
  async embed(inputs:readonly string[]){return inputs.map(()=>Float32Array.of(1,0));}};

test('a related amount, time or role cannot supply a different attribute', ()=>{
  for(const [q,absent,present] of [
    ['修理站几点开门？','修理站周日营业。','修理站早上九点开门。'],
    ['Which documents are required?','The deposit costs ten dollars.','Bring a valid photo ID.'],
    ['谁验收？','The lease is valid for two weeks.','The inspector signs off.'],
    ['机房提供预订吗？','机房在三层。','机房接受预约。'],
    ['设备的分辨率是多少？','设备每台二百元。','输出尺寸 2560×1440。'],
  ] as const) {
    assert.equal(supportsAnswer(q,absent),false,q);
    assert.equal(supportsAnswer(q,present),true,q);
  }
});

test('rejecting the leading subject cannot promote the price of another item',async()=>{
  const q='How much does an inspection cost?';
  const rows=notes(['Inspections take ten minutes.','A parking pass costs $35.']);
  for(const scorer of [undefined,{async logits(){return [4,3];}}]){
    const a=createSemanticMemoryAdapter(vectors,scorer);
    await a.prepare!(q,rows);
    assert.deepEqual(a.rank(q,rows,3),[]);
  }
});

test('pair evidence is bounded, content-bound and never suppresses a matching stated rule',async()=>{
  const q='Who repairs the lift?';
  const rows=notes(['The director owns the building.','The mechanic repairs the lift.','Never edit the lift log.', 'The former operator handled it.']);
  Object.assign(rows[2]!,{type:'rule',sourceKind:'stated'});
  Object.assign(rows[3]!,{type:'state',verifyBy:'2020-01-01'});
  const a=createSemanticMemoryAdapter(vectors,{async logits(){return [-10,2,-9,8];}});
  await a.prepare!(q,rows);
  assert.deepEqual([...a.rank(q,rows,4)].sort(),[1,2]);
  rows[1]!.readText=()=> 'The new operator owns the lift.';
  assert.deepEqual(a.rank(q,rows,4),[2]);
});

test('optional pair failure keeps encoder results and does not cache a stale previous verdict',async()=>{
  const a=createSemanticMemoryAdapter(vectors,{async logits(){throw Error('offline');}});
  const rows=notes(['The inspector maintains the bridge.']);
  const q='Who maintains the bridge?';
  await a.prepare!(q,rows);
  assert.deepEqual(a.rank(q,rows,1),[0]);
});

test('booking instructions can be implicit but a question about the price still needs money evidence',()=>{
  assert.equal(supportsAnswer('暗房怎么提前预约？','借用暗房须提前一天给值班老师发邮件。'),true);
  assert.equal(supportsAnswer('预约要多少钱？','前台负责预约。'),false);
  assert.equal(supportsAnswer('Can I make a reservation?', 'The hall closes at noon.'),false);
});

test('a weak pair must stand apart from independent alternatives, ignoring duplicate sources', async()=>{
  const q='Who approves the shift?';
  const rows=notes(['The manager signs.','The manager signs.','The director assigns shifts.']);
  for(const [scores,expected] of [[[-3,-3,-3.2],[]],[[-3,-3,-9],[0]]] as const){
    const a=createSemanticMemoryAdapter(vectors,{async logits(){return scores;}});
    await a.prepare!(q,rows);
    assert.deepEqual(a.rank(q,rows,3),expected);
  }
});
