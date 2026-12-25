/** Concurrent parent, child and retry requests debit one persistent, operator-limited account. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { tmpRoot } from '../helpers/platform.ts';
import { createRequestLedger } from '../../src/chat/request-ledger.ts';

const grant = { id:'group1',scope:'work1',until:100, requests:5,tokens:1000,microUSD:500,
  main:{requests:1,tokens:300,microUSD:100},models:['channel/model'] };
const child = { stage:'child' as const,scope:'work1',model:'channel/model',tokens:400,microUSD:200 };
const actual = { model:child.model,tokens:200,microUSD:100 };

test('preflight never spends or promises capacity and cannot outlive another debit or the approval',t => {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  let time = 10;
  const book = createRequestLedger(db,grant,()=>time);
  const other = createRequestLedger(db,grant,()=>time);
  assert.equal(book.available(child),true);
  assert.equal(book.available(child),true);
  assert.equal(book.balance().held.requests,0);
  assert.equal(book.available({...child,scope:'different'}),false);
  assert.equal(book.available({...child,stage:'unknown' as never}),false);
  const key = other.reserve(child);
  assert.equal(book.available(child),false);
  assert.throws(()=>book.reserve(child),/限额/);
  assert.equal(book.available({...child,stage:'main'}),true);
  time = grant.until;
  assert.equal(book.available({...child,stage:'main'}),false);
  time = 20;
  other.settle(key,null);
  assert.equal(book.available({...child,stage:'main'}),false);
  assert.equal(book.balance().held.requests,1);
});

test('an atomic child reservation cannot spend the remaining parent allowance, including after reopen',t => {
  const file = join(mkdtempSync(join(tmpRoot,'shared-ledger-')),'test.db');
  const a = new DatabaseSync(file), b = new DatabaseSync(file);
  t.after(()=>{a.close();b.close();});
  const left = createRequestLedger(a,grant,()=>10);
  const right = createRequestLedger(b,grant,()=>10);
  const first = left.reserve(child);
  assert.throws(()=>right.reserve(child),/限额/);
  assert.equal(right.settle(first,actual),'settled');
  assert.equal(left.settle(first,actual),'duplicate');
  assert.throws(()=>right.settle(first,{...actual,tokens:1}),/冲突/);
  const second = right.reserve(child);
  assert.ok(second);
  assert.throws(()=>left.reserve({...child,stage:'review'}),/限额/);
  const parent = left.reserve({...child,stage:'main'});
  assert.equal(right.balance().held.tokens,800);
  assert.equal(left.balance().spent.requests,1);
  assert.throws(()=>createRequestLedger(a,{...grant,tokens:2000},()=>12),/变更/);
  assert.equal(left.settle(parent,actual),'settled');
  assert.equal(right.settle(second,null),'frozen');
  assert.equal(left.balance().held.tokens,400);
  assert.throws(()=>left.reserve(child),/冻结/);
});

test('an untrusted model, missing price, invalid count, expiry or another project cannot use an approval',t => {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  let now = 0;
  const book = createRequestLedger(db,grant,()=>now);
  for (const changes of [{tokens:Number.MAX_SAFE_INTEGER},{tokens:NaN},{tokens:0},{microUSD:null},{microUSD:-1},
    {microUSD:401},{stage:'not-a-stage'},{scope:'elsewhere'},{model:'channel/other'}]) {
    assert.throws(()=>book.reserve({ ...child,...changes } as typeof child));
  }
  assert.equal(book.balance().held.requests,0);
  now = grant.until;
  assert.throws(()=>book.reserve(child),/过期/);
});

test('a bad receipt preserves the full debit and disables subsequent transfers',t => {
  for (const received of [{ ...actual,model:'other' },{ ...actual,tokens:401 },{ ...actual,microUSD:201 },{ ...actual,tokens:0 }]) {
    const db = new DatabaseSync(':memory:');
    t.after(()=>db.close());
    const book = createRequestLedger(db,grant,()=>1);
    assert.equal(book.settle(book.reserve(child),received),'frozen');
    assert.equal(book.balance().held.microUSD,child.microUSD);
    assert.throws(()=>book.reserve({...child,stage:'main'}),/冻结/);
  }
});

test('trusted pre-inference refusal counts a request, never credits a duplicate or an ambiguous transfer',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const book=createRequestLedger(db,{...grant,unknownCost:'ceiling'},()=>1);
  const first=book.reserve(child);
  assert.throws(()=>book.decline(first,'changed','proof-1'));
  book.decline(first,child.model,'proof-1');
  assert.deepEqual(book.accounting().actual,{requests:1,tokens:0,microUSD:0});
  const next=book.reserve(child);
  assert.throws(()=>book.decline(next,child.model,'proof-1'));
  assert.equal(book.accounting().active.requests,1);
  book.settle(next,null);
  assert.throws(()=>book.decline(next,child.model,'proof-2'));
  assert.equal(book.accounting().uncertain.requests,1);
  assert.equal(book.available({...child,stage:'main',relay:true}),false);
});
