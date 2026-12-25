import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { requirementLedger, requirementPrompt, splitRequirements, visibleRequirements } from '../../src/chat/requirements-ledger.ts';

test('numbered lists and additive follow-ups preserve the original language', () => {
  assert.deepEqual(splitRequirements('1. 修登录 2. 加测试；另外更新文档'), ['修登录', '加测试', '更新文档']);
  assert.deepEqual(splitRequirements('1. Write A\n2. Write B\nAlso write C'), ['Write A', 'Write B', 'write C']);
});

test('greetings and plain questions are not tracked as requirements', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE conversations(id TEXT); CREATE TABLE turns(id TEXT, json TEXT, conversation_id TEXT, started_at TEXT); INSERT INTO conversations VALUES('c'); INSERT INTO turns VALUES('t','{}','c','1')`);
    const ledger = requirementLedger(db);
    for (const text of ['r u here? how r u?', '你好', '在吗？', '这个函数是干什么的？', '你是谁']) ledger.capture('c', 't', 'm', text);
    assert.deepEqual(ledger.list('c'), []);
    ledger.capture('c', 't', 'm', '帮我修一下登录？');
    ledger.capture('c', 't', 'm', 'fix the login bug');
    ledger.capture('c', 't', 'steer', '分析为什么报错');
    const legacy = ledger.add('c', 't', 'legacy', '你是谁');
    const manual = ledger.add('c', null, 'manual', '你是谁');
    assert.equal(ledger.list('c').length, 5);
    const prompt = requirementPrompt(ledger.list('c'));
    assert.ok(!prompt.includes(legacy.id));
    assert.ok(prompt.includes(manual.id));
    assert.match(prompt, /分析为什么报错/);
    const shown = visibleRequirements(ledger.list('c')).map(i => i.id);
    assert.ok(!shown.includes(legacy.id), 'legacy chit-chat is hidden from the checklist and its count');
    assert.ok(shown.includes(manual.id));
    assert.equal(shown.length, 4);
  } finally { db.close(); }
});

test('requirements survive fresh handles, keep source and evidence, and follow the visible branch', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE conversations(id TEXT); CREATE TABLE turns(id TEXT, json TEXT, conversation_id TEXT, started_at TEXT); INSERT INTO conversations VALUES('c'); INSERT INTO turns VALUES('t','{}','c','1')`);
    const ledger = requirementLedger(db);
    ledger.capture('c', 't', 'initial', 'Write A; write B');
    ledger.capture('c', 't', 'steer', 'Also write C');
    const [a,b,c] = ledger.list('c');
    assert.deepEqual([a,b,c].map(i => i.sourceMessageId), ['initial','initial','steer']);
    assert.throws(() => ledger.update('c', {id:a.id,status:'done'},false), /证据/);
    assert.throws(() => ledger.update('c', {id:a.id,status:'dropped-by-user'},false), /状态/);
    ledger.update('c', {id:a.id,status:'done',evidence:'a.txt:1 contains A'},false);
    ledger.update('c', {id:b.id,status:'dropped-by-user'},true);
    const fresh = requirementLedger(db);
    assert.equal(fresh.list('c')[0].evidence,'a.txt:1 contains A');
    const pinned = requirementPrompt(fresh.list('c'));
    assert.ok(pinned.includes(c.id)); assert.ok(!pinned.includes(a.id)); assert.ok(!pinned.includes(b.id));
    db.exec(`UPDATE turns SET json='{"hidden":true}'`); assert.deepEqual(fresh.list('c'),[]);
    db.exec(`UPDATE turns SET json='{}'`); assert.equal(fresh.list('c').length,3);
    db.exec(`INSERT INTO turns VALUES('later','{}','c','2')`);
    fresh.update('c', {id:c.id,status:'done',evidence:'later.txt:1'}, false);
    assert.equal(fresh.list('c')[2].status,'done');
    db.exec(`UPDATE turns SET json='{"hidden":true}' WHERE id='later'`);
    assert.equal(fresh.list('c')[2].status,'open','evidence from an abandoned branch must not complete a shared ancestor');
    db.exec(`DELETE FROM conversations`); assert.deepEqual(fresh.list('c'),[]);
  } finally { db.close(); }
});
test('bounded prompt keeps omitted and long requirements accessible within the current conversation', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE conversations(id TEXT); CREATE TABLE turns(id TEXT, json TEXT, conversation_id TEXT, started_at TEXT)');
    const ledger = requirementLedger(db);
    const original = '原始要求'.repeat(1000);
    const items = Array.from({length: 24}, (_, i) => ledger.add('local', null, String(i), original + i));
    const prompt = requirementPrompt(items);
    assert.ok(Buffer.byteLength(prompt) <= 2048);
    assert.match(prompt, /另有/);
    assert.ok(prompt.includes(items[0]!.id), 'original request is visible');
    assert.ok(prompt.includes(items.at(-1)!.id), 'latest addition is visible');
    const tool = ledger.readTool('local');
    async function read(args: { id?: string; offset?: number }) {
      const reply = await tool.execute('read', args, undefined, undefined, {} as never);
      return JSON.parse((reply.content[0] as {text: string}).text);
    }
    const ids = [...(await read({})).items, ...(await read({offset: 10})).items, ...(await read({offset: 20})).items].map(i => i.id);
    assert.deepEqual(ids, items.map(i => i.id));
    const id = ids.at(-1);
    let text = '', offset: number | null = 0;
    while (offset !== null) { const page = await read({id, offset}); text += page.text; offset = page.next; }
    assert.equal(text, original + '23');
    const other = ledger.add('other', null, 'secret-source', '独立会话样例');
    await assert.rejects(read({id: other.id}), /找不到/);
  } finally { db.close(); }
});

test('numbered questions share one scope with goals, keep short questions and invalidate only the edited item', async () => {
  const { advance, begin } = await import('../../src/chat/living-goals.ts');
  const input = ['背景', '23:38 出发', '规则：', '1. 每次最多两人', '2. 必须带灯',
    '请回答下列问题：', '1. 几点睡？', '2、过桥明细', '3) 证明最优', '4. 最快者回送呢？',
    '5. 最慢者改为20分钟呢？', '6. 16分钟够吗？', '7. 规则检查', '格式要求：逐项回答', '不要只给出最终答案'].join('\n');
  const db = new DatabaseSync(':memory:');
  try {
    db.exec("CREATE TABLE conversations(id TEXT); CREATE TABLE turns(id TEXT,json TEXT,conversation_id TEXT); INSERT INTO turns VALUES('t','{}','c')");
    const ledger = requirementLedger(db);
    ledger.capture('c','t','m',input);
    ledger.capture('c','t','m',input);
    const rows = visibleRequirements(ledger.list('c'));
    const state = advance(begin(),'m',input);
    assert.equal(rows.length,7);
    assert.deepEqual(state.nodes.map(n=>n.text), rows.map(r=>r.text));
    assert.ok(state.rules.some(t=>t.includes('不要只给出')));
    assert.ok(rows[0].quote.includes('23:38'));
    assert.ok(rows[0].quote.includes('最多两人'));
    assert.ok(rows[0].quote.includes('逐项回答'));
    const tool = ledger.tool('c');
    const updates = rows.map(r=>({id:r.id,status:'completed',evidence:'已回答 '+r.text}));
    await assert.rejects(tool.execute('bad',{updates:[updates[0],{...updates[1], evidence:''}]},undefined,undefined,{} as never), /证据/);
    assert.equal(ledger.list('c')[0].status,'open');
    await tool.execute('batch',{updates},undefined,undefined,{} as never);
    await tool.execute('again',{updates},undefined,undefined,{} as never);
    assert.equal(db.prepare('SELECT count(*) n FROM chat_requirement_updates').get()!.n,7);
    ledger.update('c',{id:rows[1].id,text:'更新过桥明细'},true);
    assert.deepEqual(ledger.list('c').map(r=>r.id),rows.map(r=>r.id));
    assert.deepEqual(ledger.list('c').map(r=>r.status),['done','open','done','done','done','done','done']);
    assert.equal(ledger.list('c')[1].revision,2);
    assert.throws(()=>ledger.update('c',{id:rows[0].id,status:'accepted',evidence:'self'},false),/状态/);
  } finally {db.close();}
});

test('multiline and fenced examples preserve scope, extra work and answer coverage',async()=>{
  const {numberedQuestions,missingAnswers}=await import('../../src/chat/numbered-questions.ts');
  const prompt=['回答以下问题','1. 睡觉时间？','  标出日期','2. 改为 20 分钟呢？','另外生成报告','~~~','1. 测试？','2. 样例？','~~~'].join('\n');
  const parsed=numberedQuestions(prompt)!;
  assert.equal(parsed.items.length,2);
  assert.match(parsed.items[0],/日期/);
  assert.deepEqual(parsed.extras,['另外生成报告']);
  assert.deepEqual(missingAnswers('1. A\n2. 待补充\n~~~\n3. C\n~~~',[1,2,3]),[2,3]);
  assert.deepEqual(missingAnswers('## 1. 答案\n**2.** 27 分钟',[1,2]),[]);
  assert.deepEqual(missingAnswers('1. 证明最优\n2. 几点睡？',[1,2],new Map([[1,'1. 证明最优']])),[1,2]);
  assert.equal(numberedQuestions('任务要求\n1. 改代码\n2. 跑测试'),undefined);
});

test('quoted examples, negative constraints and capability questions never create write obligations',async()=>{
  const {numberedQuestions,actionRequired}=await import('../../src/chat/numbered-questions.ts');
  const text='请在对话中直接作答。禁止调用任何工具、运行命令、读写文件或另建任务。\n请回答以下问题\n1. 运行结果是多少？\n2. 如何保存到文件？';
  const parts=numberedQuestions(text)!;
  assert.deepEqual(parts.extras,[]);
  assert.ok(parts.rules.some(r=>r.includes('禁止调用')));
  assert.ok(!parts.items.some(actionRequired));
  const live='请在对话中直接心算作答。这是纯文字推理题，禁止调用任何工具、运行命令、读写文件或另建任务。给出七条编号答复，每一条都以阿拉伯数字和点开头，保留关键算式。请用简洁的中文，只写每问要求的信息，第 5 问只求过桥耗时。回答前请在心里逐趟核对人员、手电位置和时间，检查所有变体。';
  for(const punctuation of ['，',',','。','；','：',' ']){
    const intro=live.replace('题，禁止','题'+punctuation+'禁止');
    const sample=numberedQuestions(intro+'\n'+capitals)!;
    assert.deepEqual(sample.extras,[],punctuation);
    assert.ok(sample.rules.some(r=>r.startsWith('禁止调用')),punctuation);
  }
  assert.deepEqual(numberedQuestions(capitals+'\n不要运行命令，但请把结果保存到 out.md。')!.extras,['请把结果保存到 out.md。']);
  assert.ok(!actionRequired('1. 不要运行测试。'));
  assert.ok(actionRequired('3. 请把结果保存到 out.md 并核对内容。'));
  const groups='请回答以下问题\n1. 甲？\n2. 乙？\n还有两个问题\n1. 丙？\n2. 丁？';
  const {db,ledger,rows}=captureQuestions(groups);
  try{
    ledger.recordAnswers('c','t','1. A\n2. B\n第二组\n1. C\n2. D');
    assert.deepEqual(rows().map(r=>r.status),['done','done','done','done']);
  }finally{db.close();}
});
const capitals='请回答以下问题\n1. 中国的首都是哪里？\n2. 法国的首都是哪里？';
function captureQuestions(text:string){
  const db=new DatabaseSync(':memory:');
  db.exec("CREATE TABLE conversations(id TEXT); CREATE TABLE turns(id TEXT,json TEXT,conversation_id TEXT); INSERT INTO turns VALUES('t','{}','c')");
  const ledger=requirementLedger(db);
  ledger.capture('c','t','t',text);
  ledger.capture('c','t','t',text);
  return {db,ledger,rows:()=>ledger.list('c')};
}
test('indented solution steps cannot stand in for missing top-level answers',async()=>{
  const {missingAnswers,numberedQuestions}=await import('../../src/chat/numbered-questions.ts');
  const nested='1. 逐趟明细如下：\n   1. 甲乙过桥\n   2. 甲返回\n   3. 丙丁过桥\n3. 最短 17 分钟。';
  assert.deepEqual(missingAnswers(nested,[1,2,3]),[2]);
  assert.deepEqual(missingAnswers('   1. 北京\n   2. 巴黎',[1,2]),[]);
  const request='请回答以下问题\n1. 如何过桥？\n   1. 去程\n   2. 返程\n2. 时间够吗？';
  const parts=numberedQuestions(request)!;
  assert.equal(parts.items.length,2);
  assert.match(parts.items[0],/返程/);
});
test('non-answers, repeated headings and footers cannot discharge a question',()=>{
  const {db,ledger,rows}=captureQuestions(capitals);
  try{
    for(const reply of ['暂未作答。','好的。','稍后补充','法国的首都是哪里？\n\n以上仅供参考。','待补充。\n以上是全部回答。','未作答','会尽快处理。']){
      ledger.recordAnswers('c','t','1. 北京。\n2. '+reply);
      assert.deepEqual(rows().map(r=>r.status),['done','open'],reply);
    }
    ledger.recordAnswers('c','t','2. 法国的首都是哪里？\n巴黎。');
    assert.equal(rows()[1].status,'done');
  }finally{db.close();}
});
test('restarted question numbering preserves every group and never reuses the same answer',async()=>{
  const {changes}=await import('../../src/chat/living-goals.ts');
  const input=capitals+'\n还有两个问题\n1. 英国的首都是哪里？\n2. 德国的首都是哪里？';
  const {db,ledger,rows}=captureQuestions(input);
  try{
    assert.deepEqual(rows().map(r=>r.question),[1,2,3,4]);
    assert.deepEqual(changes(input).map(r=>r.text),rows().map(r=>r.text));
    const answered=ledger.recordAnswers('c','t','1. 北京。\n2. 巴黎。');
    assert.deepEqual(rows().map(r=>r.status),['done','done','open','open']);
    ledger.recordAnswers('c','t','3. 伦敦。\n4. 柏林。',answered);
    assert.ok(rows().every(r=>r.status==='done'));
  }finally{db.close();}
});
test('mixed action items remain open until host evidence, including free-form tails',async()=>{
  const {changes}=await import('../../src/chat/living-goals.ts');
  for(const tail of ['3. 请把以上结论保存到 answer.md。','请把结果保存到 answer.md 并核对内容。','请将结果写入 answer.md','把结果保存到 answer.md']){
    const text=capitals+'\n'+tail;
    const {db,ledger,rows}=captureQuestions(text);
    try{
      assert.equal(rows().length,3,tail);
      assert.deepEqual(changes(text).map(c=>c.text),rows().map(r=>r.text));
      ledger.recordAnswers('c','t','1. 北京。\n2. 巴黎。\n3. 好的。');
      assert.deepEqual(rows().map(r=>r.status),['done','done','open'],tail);
      await assert.rejects(ledger.tool('c').execute('fake',{id:rows()[2].id,status:'done',evidence:'保存成功'},undefined,undefined,{} as never),/回执/);
    }finally{db.close();}
  }
});
