import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {createCronScheduler, nextOccurrence} from '../../src/chat/cron.ts';

test('MausBot roles survive restart and execute in their bound local context', async t => {
  const root = mkdtempSync(join(process.env.HARNESS_TEST_TMP || tmpdir(), 'maus-cron-'));
  const roles = ['alpha','beta'].map(soul => ({id:randomUUID(), name:'same', soul}));
  const anchor = Date.now()+600000;
  const routines = roles.map(role => ({id:randomUUID(), botId:role.id, target:'bot', runOn:'maus', enabled:true,
    name:'check', prompt:'inspect', schedule:{type:'interval',anchorAt:anchor,everyMinutes:15}, durationMinutes:5,timeoutMinutes:2}));
  const calls = [], sends = [];
  let db, scheduler, hold=false;
  const engine = {createConversation:()=>({id:randomUUID()}), async runToCompletion(id,input) {
    calls.push({id,...input});
    if (hold) await new Promise(resolve=>input.signal.addEventListener('abort',resolve,{once:true}));
    return {turn:{id:randomUUID(),status:input.signal.aborted?'aborted':'done',blocks:[]},text:'done'};
  }};
  function open() {
    db=new DatabaseSync(join(root,'cron.db'));
    scheduler=createCronScheduler({engine,store:{db,getConversation:()=>({})},bus:{emit(){}},settings:()=>({bot:{project:root},cron:{enabled:true}}),deliver:msg=>sends.push(msg)});
  }
  open();
  t.after(async()=>{await scheduler.stop();db.close();rmSync(root,{recursive:true,force:true});});
  const jobs=roles.map((r,i)=>scheduler.importMaus(r,routines[i]).jobId);
  await scheduler.stop();db.close();open();
  assert.deepEqual(scheduler.mausRoles().sort((a,b)=>a.soul.localeCompare(b.soul)),roles);
  for (const [i,role] of roles.entries()) {
    assert.equal(scheduler.importMaus(role,routines[i]).jobId,jobs[i]);
    const job=scheduler.get(jobs[i]);
    assert.equal(job.enabled,false); assert.equal(job.nextRunAt,null); assert.equal(job.maus.roleId,role.id);
    assert.equal(nextOccurrence(job,anchor-1),anchor); assert.equal(nextOccurrence(job,anchor),anchor+900000);
    assert.throws(()=>scheduler.save({id:job.id,deliver:'bot'}));
    await scheduler.runNow(job.id);await scheduler.whenIdle();
    assert.ok(calls[i].text.includes(role.soul));assert.ok(calls[i].text.includes(role.id));assert.match(calls[i].text,/5 分钟/);assert.equal(calls[i].access,'read');
  }
  assert.equal(scheduler.list().length,2);assert.notEqual(calls[0].id,calls[1].id);
  for(const patch of [{runOn:'cloud'},{runOn:'future'},{botId:roles[1].id},{unknownOption:1},{schedule:{...routines[0].schedule,endsAt:anchor+3600000}}]) {
    assert.throws(()=>scheduler.importMaus(roles[0],{...routines[0],...patch}));
  }
  assert.throws(()=>scheduler.importMaus({...roles[0],soul:'changed'},routines[0]));
  assert.throws(()=>scheduler.importMaus(roles[0],{...routines[0],prompt:'changed'}));
  await scheduler.tick(); assert.equal(calls.length,2);
  hold=true;t.mock.timers.enable({apis:['setTimeout']});
  await scheduler.runNow(jobs[0]); const signal=calls.at(-1).signal;
  t.mock.timers.tick(119999);assert.equal(signal.aborted,false);
  t.mock.timers.tick(1);assert.equal(signal.aborted,true);await scheduler.whenIdle();
  assert.equal(scheduler.get(jobs[0]).lastStatus,'timeout');assert.deepEqual(sends,[]);
});