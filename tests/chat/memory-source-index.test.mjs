import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { bindMemorySources, resolveMemorySource } from '../../src/chat/memory-source.ts';
import { memoryHost } from '../../src/chat/memory-host.ts';
import { openJournal } from '../../src/chat/journal.ts';
import { openChatStore } from '../../src/chat/store.ts';
import { tmpRoot } from '../helpers/platform.ts';

test('indexed source hot path visits matching rows only; append failure, torn tail and projection rebuild recover', t => {
  const runtime=fs.mkdtempSync(join(tmpRoot,'source-index-'));

  const store=openChatStore(runtime), db=store.db;
  t.after(()=>{db.close(); fs.rmSync(runtime,{recursive:true,force:true,maxRetries:5,retryDelay:120});});
  const viewer={id:'viewer',project:runtime,origin:'user',permission:'ask',archived:false};
  store.saveConversation({...viewer,title:'fixture',createdAt:'2025-01-01',updatedAt:'2025-01-01'});
  const turn={id:'legacy',conversationId:viewer.id,userText:'fixture',status:'done',blocks:[],startedAt:'2025-01-01',undone:false};
  store.saveTurn(turn);
  const row=seq=>({version:0,seq,event_id:`ev-${seq}`,session_id:viewer.id,type:'notification',ts:'fixture',payload:{},visibility:'session'});
  const count=50000, path=join(runtime,'chat-events.jsonl');
  const bulk=Array.from({length:count},(_,i)=>JSON.stringify(row(i+1))+'\n').join('');
  fs.writeFileSync(path,bulk);
  const writer=openJournal(runtime,()=>{},db);
  const host=memoryHost(viewer,'read',store), scope=`project:${runtime}`;
  writer.append({...row(count+1),type:'turn',payload:{turnId:turn.id}});
  writer.append({...row(count+2),visibility:'private'});
  const direct={scope,text:'direct'}, legacy={scope,text:'legacy'}, hidden={scope,text:'private'};
  viewer.lastMemoryInjection={entries:[direct,legacy,hidden]};
  let jsonBytes=0, rows=0;
  const plans=new Set();
  const read=fs.readSync;
  const readSpy=t.mock.method(fs,'readSync',(...args)=>{const n=read(...args); jsonBytes+=n; return n;});
  syncBuiltinESMExports();
  const prepare=db.prepare.bind(db);
  db.function('count_source_row',()=>{rows++;return 1;});
  const sqlSpy=t.mock.method(db,'prepare',sql=>{
    if (sql.startsWith('SELECT * FROM journal_sources WHERE')) {
      const measured=sql.replace(' WHERE ',' WHERE count_source_row() AND ');
      for (const line of prepare('EXPLAIN QUERY PLAN '+measured).all(null)) {
        assert.match(line.detail,/SEARCH journal_sources USING/);plans.add(line.detail);
      }
      return prepare(measured);
    }
    return prepare(sql);
  });
  try {
    bindMemorySources(runtime,store,viewer,host,[{receipt:direct,ids:[`ev-${count}`]},{receipt:legacy,ids:[turn.id]},
      {receipt:hidden,ids:[`ev-${count+2}`,'nonexistent']}]);
    assert.equal(rows,2);assert.equal(jsonBytes,0);assert.equal(hidden.sourceRef,undefined);
    const meta=resolveMemorySource(runtime,store,viewer,host,direct.sourceRef);
    assert.deepEqual(meta,{seq:count,type:'notification',ts:'fixture'});assert.equal(rows,3);
    assert.equal(resolveMemorySource(runtime,store,viewer,host,legacy.sourceRef).seq,count+1);assert.equal(rows,4);
    assert.equal(resolveMemorySource(runtime,store,viewer,host,'forged'),null);assert.equal(rows,4);assert.equal(jsonBytes,0);
    t.diagnostic(`${count+2} journal records; binding read 2 SQL rows; each valid click read 1; forged click read 0; JSONL bytes read ${jsonBytes}`);
    for(const plan of plans)t.diagnostic(plan);
  } finally {sqlSpy.mock.restore();readSpy.mock.restore();syncBuiltinESMExports();}
  db.exec("CREATE TRIGGER fail_index BEFORE INSERT ON journal_sources BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
  writer.append(row(count+3)); db.exec('DROP TRIGGER fail_index');
  bindMemorySources(runtime,store,viewer,host,[{receipt:direct,ids:[`ev-${count+3}`]}]);
  assert.equal(resolveMemorySource(runtime,store,viewer,host,direct.sourceRef).seq,count+3);
  db.exec('DROP TABLE journal_sources');
  assert.equal(resolveMemorySource(runtime,store,viewer,host,legacy.sourceRef).seq,count+1);
  db.exec('DROP TABLE journal_sources; DROP TABLE journal_source_cursor');fs.appendFileSync(path,'{"partial":');
  const reopened=openJournal(runtime,()=>{},db);assert.equal(reopened.seq,count+3);
  assert.equal(resolveMemorySource(runtime,store,viewer,host,legacy.sourceRef).seq,count+1);
  reopened.append(row(count+4));assert.equal(prepare('SELECT max(seq) AS n FROM journal_sources').get().n,count+4);
});
