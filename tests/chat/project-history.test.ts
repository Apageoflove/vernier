import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {mkdtempSync,rmSync} from 'node:fs';
import type {ChatHttpContext} from '../../src/chat/http.ts';
import {openChatStore,createEventBus} from '../../src/chat/store.ts';
import {projectHistory} from '../../src/chat/project-history.ts';
import type {Conversation, Turn} from '../../src/chat/types.ts';
import {tmpRoot} from '../helpers/platform.ts';

test('project history retains merged work, paginates and omits hidden, foreign, assistant and discarded records',t=>{
 const dir=mkdtempSync(join(tmpRoot,'timeline-'));
 const store=openChatStore(dir), db=store.db;
 t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
 db.exec("CREATE TABLE IF NOT EXISTS worktrees (path TEXT,repoRoot TEXT,branch TEXT,state TEXT,conversationId TEXT)");
 const main=join(dir,'main');
 for(const id of ['owner','same','branch','discarded','different','bot','archived']){
   const project=['owner','same','bot','archived'].includes(id)?main:join(dir,id);
   store.saveConversation({id,origin:id==='bot'?'assistant:app':'user',title:id,updatedAt:'2026-01-01',project,archived:id==='archived'} as Conversation);
   if(['branch','discarded'].includes(id))db.prepare("INSERT INTO worktrees(path,repoRoot,branch,state,conversationId) VALUES(?,?,?,?,?)").run(project,main,id,id==='branch'?'merged':'discarded',id);
   for(let i=0;i<(id==='same'?43:1);i++){
     const turn={id:id+i,conversationId:id,hidden:i===1,status:'done',userText:'question',startedAt:'2026-01-01',blocks:[
       {kind:'subagent',childTurns:[{kind:'tool',status:'done',name:'edit',args:{path:'a.ts'},result:'PRIVATE TOOL BODY'}]},
       ...[null, 'not-a-file.ts', ['ignored.ts'], {path:17}, {path:{path:'not-a-file.ts'}}, {file:'wrong.ts'}]
         .map(args=>({kind:'tool',status:'done',name:'read',args})),
       {kind:'tool',status:'denied',name:'write',args:{path:'denied.ts'}},
       {kind:'tool',status:'done',name:'read',args:{path:'b.ts'}},
       {kind:'text',text:'answer'}]} as unknown as Turn;
     store.saveTurn(turn);
   }
 }
 const first=projectHistory(store,'owner');
 assert.equal(first.scope.hasWorktrees,true);
 assert.equal(first.turns.length,40);
 assert.equal(first.turns[0]?.state,'merged');
 assert.deepEqual(first.turns[0]?.files,['a.ts','b.ts']);
 assert.ok(!JSON.stringify(first).includes('PRIVATE TOOL BODY'));
 const rest=projectHistory(store,'owner',first.next);
 assert.equal(rest.next,0);
 const all=[...first.turns,...rest.turns];
 assert.equal(new Set(all.map(t=>t.id)).size,43);
 assert.ok(all.every(t=>['same','branch'].includes(t.conversationId)&&t.id!=='same1'));
 assert.throws(()=>projectHistory(store,'bot'));
});

test('workbench history uses an authenticated, single numeric cursor and rejects unrelated query strings',{timeout:20000},async t=>{
 const dir=mkdtempSync(join(tmpRoot,'history-http-'));
 const {startWorkbench}=await import('../../src/workbench/server.ts');
 // This route needs the session store only. Avoid starting unrelated background services in the HTTP fixture.
 const store=openChatStore(dir);
 const chat={bus:createEventBus(),engine:{projectHistory:(id:string,before:number)=>projectHistory(store,id,before)}} as ChatHttpContext;
 const conversation=(id:string)=>({id,origin:'user',title:id,project:dir,updatedAt:new Date().toISOString()} as Conversation);
 const owner=conversation('owner'),peer=conversation('peer');
 store.saveConversation(owner);store.saveConversation(peer);
 for(let i=0;i<43;i++){
   store.saveTurn({id:'row-'+i,conversationId:peer.id,startedAt:new Date().toISOString(),userText:'q',status:'done',blocks:[],attachments:[],usage:null,endedAt:null,modelId:null,undone:false} as Turn);
 }
 const server=await startWorkbench({list:()=>({tasks:[]}),inspect:()=>null,create:()=>({}),act:()=>({})},{port:0,chat});
 t.after(async()=>{await server.close();store.db.close();rmSync(dir,{recursive:true,force:true,maxRetries:4});});
 const entry=new URL(server.url);
 const headers={authorization:'Bearer '+new URLSearchParams(entry.hash.slice(1)).get('key')};
 const url=entry.origin+'/api/chat/conversations/'+owner.id+'/project-history';
 assert.equal((await fetch(url+'?before=0')).status,401);
 const get=(query:string)=>fetch(url+query,{headers});
 const res=await get('?before=0');
 assert.equal(res.status,200);
 const page=await res.json() as {turns:unknown[];next:number};
 assert.equal(page.turns.length,40);assert.ok(page.next>0);
 const next=await get('?before='+page.next);
 assert.equal(next.status,200);assert.equal(((await next.json()) as {turns:unknown[]}).turns.length,3);
 for(const bad of ['?before=-1','?before=1&before=3','?before=3&x=4','?before=','?after=123','?before=9.9','?before=7%2F'])assert.equal((await get(bad)).status,404);
 assert.equal((await fetch(url.replace('/project-history','')+'?before=0',{headers})).status,404);
});

test('nested worktree lineage records the parent checkout, never an invented main merge',t=>{
 const dir=mkdtempSync(join(tmpRoot,'lineage-'));
 const store=openChatStore(dir),db=store.db;
 t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
 db.exec("CREATE TABLE worktrees (path TEXT,repoRoot TEXT,branch TEXT,state TEXT,conversationId TEXT,parentPath TEXT)");
 const repo=join(dir,'repo');
 for(const id of ['repo','review','fix','lost']){
   const project=join(dir,id);
   store.saveConversation({id,origin:'user',title:id,updatedAt:'2026-01-01',project} as Conversation);
   if(id!=='repo')db.prepare('INSERT INTO worktrees VALUES(?,?,?,?,?,?)').run(project,repo,id,id==='review'?'active':'merged',id,
     id==='review'?null:join(dir,id==='fix'?'review':'gone'));
   store.saveTurn({id,conversationId:id,userText:'check',startedAt:'2026-01-01',status:'done',blocks:[]} as unknown as Turn);
 }
 const history=projectHistory(store,'repo');
 assert.equal(history.scope.hasWorktrees,true);
 assert.deepEqual(history.turns.map(r=>[r.id,r.parentBranch]),[['lost',null],['fix','review'],['review','']]);
 assert.equal(projectHistory(store,'fix').scope.parentBranch,'review');
});
