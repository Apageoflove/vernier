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
