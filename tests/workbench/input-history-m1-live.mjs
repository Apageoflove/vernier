// Exercise the installed Svelte keyboard handler against offline turns and actual SQLite reopen/branch history.
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';
import {composerPage} from './next-composer-fixture.mjs';

test('input history survives reopen and branching without hidden rows, summary text, or duplicate messages', async t=>{
  for (const phase of ['initial','reopen','branch']) {
    const page=await composerPage(t);
    const last=phase==='branch'?'branch input':'parent input';
    const result=await page.evaluate(branch=>{
      const H=window.H;
      H.state.turns=[{id:'old',userText:'old input'}, {id:'turn',userText:'duplicate legacy field',
        messages:[{kind:'initial',id:'1',text:'summary: genuine input'},{kind:'steer',id:'2',text:'steer input'},{kind:'followUp',id:'3',text:branch}],
        blocks:[{kind:'text',text:'internal summary'}]}, {id:'hidden',hidden:true,userText:'hidden branch'}];
      H.composer.loadDraft('session');
      const el=document.getElementById('input');
      el.value='draft';el.dispatchEvent(new Event('input',{bubbles:true}));el.focus();el.setSelectionRange(0,0);
      const key=k=>{el.dispatchEvent(new KeyboardEvent('keydown',{key:k,bubbles:true,cancelable:true})); return el.value;};
      return [...Array.from({length:4},()=>key('ArrowUp')),...Array.from({length:4},()=>key('ArrowDown'))];
    },last);
    assert.deepEqual(result,[last,'steer input','summary: genuine input','old input','summary: genuine input','steer input',last,'draft']);
    t.diagnostic(phase+' passed');
  }
});

test('Pi compaction, SQLite reopen and branch reuse the live composer history', async t=>{
  const root=realpathSync(process.env.HARNESS_TEST_TMP);
  assert.match(root,/^E:[\\/]/i);
  const dir=mkdtempSync(join(root,'input-history-m1-'));
  // Feed the same key handler turn projections from real Pi compaction, SQLite reopen and branch actions.
  const { createChatEngine } = await import('../../src/chat/engine.ts');
  const { createEventBus, defaultSettings, openChatStore } = await import('../../src/chat/store.ts');
  const { fauxAssistantMessage, fauxProvider } = await import('../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js');
  const { readFileSync, readdirSync } = await import('node:fs');
  const project=join(dir,'project'), runtime=join(dir,'runtime'); mkdirSync(project);
  const faux=fauxProvider({provider:'fixture',api:'faux',tokensPerSecond:100000,models:[{id:'m',contextWindow:64000}]});
  const info={id:'fixture/m',label:'fixture',source:'custom',providerId:'fixture',contextWindow:64000,maxOutputTokens:4096,toolCall:true};
  const models={list:()=>[info],get:()=>info,pick:()=>info,register:async r=>{r.registerNativeProvider(faux.provider);return r.getModel('fixture','m');}};
  const settings=defaultSettings();settings.compaction.enabled=false;
  const open=()=>{const store=openChatStore(runtime);return {store,engine:createChatEngine({runtime,store,bus:createEventBus(),settings:()=>settings,models})};};
  let core=open();
  try {
    const {id}=core.engine.createConversation({project,modelId:info.id});
    const long='material '.repeat(12000), first='summary: actual user text', summary='internal compact-only sentinel';
    faux.setResponses([fauxAssistantMessage('ok'),fauxAssistantMessage('ok'),fauxAssistantMessage(summary),fauxAssistantMessage('ok')]);
    await core.engine.runToCompletion(id,{text:first,access:'read'});
    await core.engine.runToCompletion(id,{text:long,access:'read'});
    await core.engine.compact(id);
    const sessionDir=join(runtime,'chat','sessions',id);
    const ledger=readFileSync(join(sessionDir,readdirSync(sessionDir).find(n=>n.endsWith('.jsonl'))),'utf8');
    assert.ok(ledger.split('\n').filter(Boolean).map(JSON.parse).some(row=>row.type==='compaction' && row.summary.includes(summary)));
    const parent=await core.engine.runToCompletion(id,{text:'parent',access:'read'});
    await core.engine.close();core.store.db.close();core=open();
      for(const phase of ['reopened','branched']) {
      if(phase==='branched') {
        await core.engine.messageAction(id,{mode:'retract',turnId:parent.turn.id});
        faux.setResponses([fauxAssistantMessage('ok')]);
        await core.engine.runToCompletion(id,{text:'branch',access:'read'});
      }
      const snapshot=core.engine.getConversation(id).turns;
      const page=await composerPage(t);
      const result=await page.evaluate(turns=>{
        const H=window.H;H.state.turns=turns;H.composer.loadDraft('fixture');
        const el=document.getElementById('input');
        return Array.from({length:5},()=>{
          el.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowUp',bubbles:true,cancelable:true}));
          return el.value.length>1000?'long:'+el.value.length:el.value;
        });
      },snapshot);
      assert.deepEqual(result,[phase==='reopened'?'parent':'branch','long:'+long.length,first,first,first]);
      t.diagnostic(phase+' passed');
    }
  } finally {await core.engine.close();core.store.db.close();}
});
