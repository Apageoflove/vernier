/** Validate the public stream contract, replay compatibility and follow-up permissions. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { WorkbenchController } from '../../src/workbench/controller.ts';
import { PublicStream, TurnChanges, changePreview, type ProgressItem } from '../../src/pi/progress.ts';
import { tmpRoot } from '../helpers/platform.ts';
import { createTranslator } from '../../src/chat/engine-stream.ts';
import type { TurnBlock } from '../../src/chat/types.ts';

test('one turn compares against the initial content and distinguishes a new empty file from a reversion',()=>{
  const edits=new TurnChanges();
  edits.committed('a.ts','old','middle',false);
  assert.equal(edits.committed('a.ts','middle','new',false).before,'old');
  assert.equal(edits.committed('a.ts','new','old',false).reverted,true);
  assert.equal(edits.committed('b.ts','','',true).created,true);
  assert.equal(edits.committed('b.ts','','value',false).reverted,false);
});

test('stop targets the active operation, aborts its model stream and preserves committed public activity',async()=>{
  const root=mkdtempSync(`${tmpRoot}/harness-cancel-`);let ready!:()=>void;const entered=new Promise<void>(resolve=>{ready=resolve;});
  let stopped=false, finishCalls=0;
  const board=new WorkbenchController(root,async(cmd,args,context)=>{
    if(cmd==='new')return {scope:[root],regression:[]};
    if(cmd==='turn'){
      context?.onProgress?.({id:'note',kind:'note',text:'开始核对',status:'done'});ready();
      await new Promise<void>(resolve=>context?.signal?.addEventListener('abort',()=>{stopped=true;resolve();},{once:true}));
      return {aborted:true,text:'',toolEvents:[]};
    }
    if(cmd==='finish')finishCalls++;return {};
  });
  const t=await board.create({project:root,kind:'read',prompt:'check',files:[],cases:[]});
  await board.act(t.id,'run',{});
  await entered;const id=board.detail(t.id).activeRun?.id;
  await assert.rejects(()=>board.act(t.id,'cancel',{runId:'stale'}));
  assert.equal(stopped,false);await board.act(t.id,'cancel',{runId:id});
  for(let i=0;i<80&&board.detail(t.id).stage==='running';i++)await new Promise(r=>setTimeout(r,10));
  const task=board.detail(t.id);assert.ok(stopped);assert.equal(finishCalls,0);
  assert.equal(task.processTurns?.[0].status,'interrupted');assert.equal(task.processTurns?.[0].items[0].text,'开始核对');
  await board.act(t.id,'cancel',{runId:id});await board.close();
});

test('restart restores the prior follow-up stage, preserves the partial response and never replays a write',async()=>{
  const root=mkdtempSync(`${tmpRoot}/harness-interrupt-recovery-`);
  const initial=new WorkbenchController(root,async()=>({scope:[root],regression:[]}));
  const seed=await initial.create({project:root,kind:'read',prompt:'核对示例',files:[],cases:[]});await initial.close();
  const crashed={...seed,started:true,stage:'running',activeRun:{id:'op',prior:'review',followup:true,stopping:false,committing:false},processTurns:[
    {id:'cut',role:'lead',question:'依据是什么',startedAt:new Date().toISOString(),endedAt:null,status:'active',answer:'',items:[{id:'partial',kind:'answer',status:'active',text:'已读到首行'}]},
  ]};
  const disk=new DatabaseSync(join(root,'workbench.sqlite'));try{disk.prepare('update board_jobs set payload=? where id=?').run(JSON.stringify(crashed),seed.id);}finally{disk.close();}
  const calls:string[]=[];let history='';
  const board=new WorkbenchController(root,async(action,args,context)=>{calls.push(action);history=context?.history??'';return {text:'收到'};});
  try{
    const restored=board.detail(seed.id);
    assert.equal(restored.stage,'review');assert.equal(restored.processTurns?.[0].status,'interrupted');assert.equal(restored.activeRun,undefined);assert.deepEqual(calls,[]);
    await board.act(seed.id,'followup',{question:'继续说明'});
    await board.close();assert.deepEqual(calls,['turn']);assert.match(history,/中断/);assert.match(history,/已读到首行/);
  }finally{await board.close();}
});

test('change previews omit matching edges and redact workspace text', () => {
  const change=changePreview('value.ts','first\ntoken=oldvalue\nlast','first\nnew\nlast');
  assert.equal(change.line,2);assert.equal(change.before,'token=[REDACTED]');assert.equal(change.after,'new');
});

test('distant edits have separate line-numbered hunks even when the old excerpt was truncated',()=>{
  const middle=Array.from({length:220},(_,i)=>'unchanged line '+i).join('\n');
  const change=changePreview('file.ts','old start\n'+middle+'\nold end\n','new start\n'+middle+'\nnew end\n');
  assert.equal(change.patch?.match(/^@@ /gm)?.length,2);
  assert.match(change.patch!,/\+new end/);assert.ok(!change.patch?.includes('unchanged line 104'));
});

test('only explicit public summaries become reasoning text and final snapshots replace deltas', () => {
  const items = new Map<string, ProgressItem>();
  const stream = new PublicStream(item => items.set(item.id, item));
  stream.provider({type:'response.reasoning_text.delta',delta:'PRIVATE_CANARY'});
  stream.provider({type:'thinking_delta',delta:'PRIVATE_CANARY'});
  stream.provider({type:'response.reasoning_summary_text.delta',item_id:'rs1',summary_index:0,delta:'检查'});
  stream.provider({type:'response.reasoning_summary_text.done',item_id:'rs1',summary_index:0,text:'检查用例'});
  stream.provider({type:'response.output_item.done',item:{id:'rs1',type:'reasoning',encrypted_content:'PRIVATE_CANARY',summary:[{type:'summary_text',text:'检查用例'}]}});
  assert.deepEqual([...items.values()].map(i=>[i.kind,i.text,i.status]),[['summary','检查用例','done']]);
});

test('chat records reasoning phases and public summaries without forwarding raw thinking', () => {
  const blocks = new Map<string, TurnBlock>();
  const translator = createTranslator({
    sink: () => ({ get: id => blocks.get(id), ids: () => [...blocks.keys()], upsert: block => { blocks.set(block.id, block); },
      delta: () => assert.fail('Raw thinking must not be streamed to the workbench'), touch() {}, toolStart() {}, toolEnd() {} }),
    isDenied: () => false, onToolEnd() {}, onAssistantEnd() {},
  });
  translator.beginRequest();
  translator.handle({ type: 'message_start', message: { role: 'assistant' } });
  translator.handle({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'raw reasoning' } });
  translator.handle({ type: 'message_update', assistantMessageEvent: { type: 'thinking_end', content: 'raw reasoning' } });
  translator.provider({ type: 'response.reasoning_summary_text.done', item_id: 'one', summary_index: 0, text: '已检查工作区' }, 'openai-responses');
  translator.handle({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'raw reasoning' }] } });
  const thinking = [...blocks.values()].filter(block => block.kind === 'thinking');
  assert.deepEqual(thinking.map(block => block.text), ['', '已检查工作区']);
  assert.ok(thinking.every(block => block.endedAt));
});

test('public activity is visible before the model returns and follow-up retains its own user message', async () => {
  const root=mkdtempSync(`${tmpRoot}/harness-conversation-`);
  let release!:()=>void; const hold=new Promise<void>(resolve=>{release=resolve;});
  let started!:()=>void; const ready=new Promise<void>(resolve=>{started=resolve;});
  const board=new WorkbenchController(root,async (command,args,interaction)=>{
    if(command==='new')return {scope:[root],regression:[]};
    if(command==='turn'){
      interaction?.onProgress?.({kind:'summary',id:'rs1',text:'读取已声明的文件',status:'active'});
      started(); await hold;
      if(interaction?.question)assert.equal(args.role,'lead');
      return {modelId:'fixture',text:'已核对',toolEvents:[],usage:{input:3,output:2,cacheRead:4,cacheWrite:0,totalTokens:9},billing:{source:'unknown',costUSD:null}};
    }
    return {};
  });
  try {
    const t=await board.create({kind:'read',project:root,prompt:'初始任务',files:[],cases:[]});
    await board.act(t.id,'run',{}); await ready;
    assert.equal(board.detail(t.id).processTurns?.[0].items[0].text,'读取已声明的文件');
    release();
    for(let n=0;n<100&&board.detail(t.id).stage==='running';n++)await new Promise(r=>setTimeout(r,10));
    await board.act(t.id,'followup',{question:'依据是什么？'});
    for(let n=0;n<100&&board.detail(t.id).stage==='running';n++)await new Promise(r=>setTimeout(r,10));
    const turns=board.detail(t.id).processTurns!;
    assert.deepEqual(turns[0].usage,{input:3,output:2,cacheRead:4,cacheWrite:0,totalTokens:9});
    assert.deepEqual(turns[0].billing,{source:'unknown',costUSD:null});
    assert.equal(turns.length,2);assert.equal(turns[1].question,'依据是什么？');assert.equal(turns[1].status,'done');
  } finally {release();await board.close();}
});
