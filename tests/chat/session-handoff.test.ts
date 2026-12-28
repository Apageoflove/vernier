import test from 'node:test';
import assert from 'node:assert/strict';
import { handoff } from '../../src/chat/conversation-transfer.ts';
import type { Conversation,Turn } from '../../src/chat/types.ts';
const c={id:'s',project:'E:/sample',title:'ui'} as Conversation;
const make=(id:string,userText:string)=>({id,userText,status:'done',blocks:[{id:'a',kind:'text',text:'reply'}]}) as Turn;
test('long handoff retains original, latest changes, failed checks and no raw traces or hidden branches',()=>{
  const rows=Array.from({length:200},(_,i)=>make(String(i),'x'.repeat(1500)));
  rows[0].userText='最初要求';
  rows[199].userText='最终修正';
  rows[199].blocks.push({kind:'thinking',text:'SECRET_RAW'} as any,{kind:'change',change:{path:'src/a'}} as any);
  rows[199].verification={checks:[{command:'check',exitCode:2}],state:'failed'} as any;
  rows.push({...make('hidden','SECRET_HIDDEN'),hidden:true},{...make('withdrawn','SECRET_OLD'),withdrawnAt:'now'});
  const result=handoff(c,rows,[{turnId:'199',text:'还需修复',status:'blocked'} as any]);
  for(const s of ['最初要求','最终修正','还需修复','src/a','退出码 2'])assert.ok(result.brief.includes(s),s);
  assert.doesNotMatch(result.brief,/SECRET/);
  assert.ok(result.brief.length<24000);
  assert.equal(result.pending,1);
});
test('handoff rejects an active or empty conversation',()=>{
  assert.throws(()=>handoff(c,[],[]),/没有/);
  assert.throws(()=>handoff(c,[{...make('one','a'),status:'running'}],[]),/运行/);
});
