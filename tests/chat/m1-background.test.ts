import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createDigestService } from '../../src/chat/assistant-digest.ts';
import { requirementLedger } from '../../src/chat/requirements-ledger.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import { approveHooks, runHooks } from '../../src/chat/user-hooks.ts';
import { tmpRoot } from '../helpers/platform.ts';

function fixture() {
  mkdirSync(tmpRoot, {recursive:true});
  const root = mkdtempSync(join(tmpRoot,'m1-background-'));
  const store = openChatStore(join(root,'runtime'));
  const at = '2026-12-02T23:00:00.000Z';
  function conversation(id:string) {
    const project = join(root,id);
    mkdirSync(project);
    store.saveConversation({id,project,title:'同名任务',modelId:null,mode:'chat',permission:'full',thinking:'off',pinned:false,archived:false,origin:'user',createdAt:at,updatedAt:at,lastStatus:'idle',unread:false});
    return project;
  }
  return {root,store,at,conversation,close(){store.db.close(); rmSync(root,{recursive:true,force:true});}};
}

test('digest posts current, reverted and unreadable evidence only from included conversations', async () => {
  const f = fixture();
  try {
    const ledger = requirementLedger(f.store.db);
    for (const id of ['active','undone','offline','disconnected','unreadable','excluded']) {
      f.conversation(id);
      f.store.saveTurn({id,conversationId:id,userText:'检查',modelId:null,attachments:[],status:'done',startedAt:f.at,endedAt:f.at,usage:null,undone:id==='undone',blocks:[{kind:'subagent',id:'v',agentId:'v',agentType:id,description:'',status:'completed',summary:'',modelId:null,childTurns:[],verdict:'PASS'}]});
    }
    const missing = ledger.add('offline',null,'s','待核来源');
    f.store.db.prepare('UPDATE chat_requirements SET item=? WHERE id=?').run('{',missing.id);
    rmSync(join(f.root,'disconnected'),{recursive:true});
    const readTurns=f.store.listTurns.bind(f.store);
    f.store.listTurns=(id,hidden)=>{if(id==='unreadable') throw Error('fixture unavailable'); return readTurns(id,hidden);};
    f.conversation('destination');
    const settings = defaultSettings();
    settings.assistant!.excludedProjects=[join(f.root,'excluded')];
    const service=createDigestService({store:f.store,settings:()=>settings,bus:createEventBus(),home:()=>f.root,now:()=>Date.parse('2026-12-03T10:00:00Z'),engine:{createConversation:()=>f.store.getConversation('destination')!,updateConversation:()=>f.store.getConversation('destination')!}});
    const run=await service.runNow();
    assert.equal(run.status,'posted');
    assert.match(run.text,/active: PASS/);
    assert.doesNotMatch(run.text,/undone: PASS|disconnected: PASS|excluded/);
    assert.match(run.text,/已撤回/);
    assert.match(run.text,/待核/);
  } finally { f.close(); }
});

test('empty ledger leaves project empty and repeating a blocked update records it once', async () => {
  const f=fixture();
  try {
    const project=f.conversation('project');
    const restore=()=>requirementLedger(f.store.db);
    approveHooks(join(f.root,'runtime'),f.store,[],{hooks:{Stop:[{hooks:[{type:'builtin',name:'ledger-gate'}]}]}});
    const stop = () => runHooks(f.store,'Stop',{conversationId:'project',turnId:null,project},false);
    assert.equal((await stop()).blocked,false);
    assert.equal((await stop()).blocked,false);
    assert.deepEqual(readdirSync(project),[]);
    const item=restore().add('project',null,'m','需要授权');
    const patch={id:item.id,status:'blocked',evidence:'等待用户授权'};
    restore().update('project',patch,false);
    restore().update('project',patch,false);
    const count=()=>f.store.db.prepare('SELECT count(*) AS n FROM chat_requirement_updates WHERE requirement=?').get(item.id)?.n;
    assert.equal((await stop()).blocked,true);
    assert.equal((await stop()).blocked,true);
    assert.deepEqual(readdirSync(project),[]);
    assert.equal(count(),1);
    restore().update('project',{...patch,evidence:'新的阻塞原因'},false);
    assert.equal(count(),2);
  } finally { f.close(); }
});
