import {isAbsolute, normalize} from 'node:path';
import type {ChatStore, Turn, TurnBlock} from './types.ts';

type Checkout={parentPath?:string|null;path:string;repoRoot:string;branch:string;state:string;conversationId:string};
function key(value:string){
  const path=normalize(value).replace(/[\\/]$/,'');
  return process.platform==='win32'?path.toLowerCase():path;
}

/** History is a local projection. Do not run Git, read working files or transmit other chats to a model. */
export function projectHistory(store:ChatStore,id:string,before=0){
  const owner=store.getConversation(id);
  if(!owner||owner.origin!=='user'||!isAbsolute(owner.project)||/^[/\\]{2}/.test(owner.project))
    throw Error('请使用本地项目会话');
  const db=store.db;
  const rows=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='worktrees'").get()
    ? db.prepare("SELECT * FROM worktrees WHERE state IN ('active','merged') ORDER BY rowid").all() as Checkout[] : [];
  const byPath=new Map(rows.map(w=>[key(w.path),w]));
  const root=(path:string)=>key(byPath.get(key(path))?.repoRoot??path);
  const project=root(owner.project);
  const related=new Map(store.listConversations().filter(c=>c.id!==id&&c.origin==='user'&&!c.archived&&
    isAbsolute(c.project)&&root(c.project)===project).map(c=>[c.id,c]));
  const current=byPath.get(key(owner.project));
  // A checkout can merge into a parent worktree. Only disclose a parent from this repository.
  function lineage(checkout?:Checkout){
    const parent=checkout?.parentPath?byPath.get(key(checkout.parentPath)):undefined;
    const parentBranch=!checkout?.parentPath||key(checkout.parentPath)===project?''
      :parent&&key(parent.repoRoot)===project?parent.branch:null;
    return {branch:checkout?.branch||'',state:checkout?.state||'',parentBranch};
  }
  const scope={...lineage(current),hasWorktrees:!!current||[...related.values()].some(c=>byPath.has(key(c.project)))};
  if(!related.size)return {scope,turns:[],next:0};
  // Keyset pagination avoids shifting older rows when another agent posts during review.
  const stmt=db.prepare('SELECT rowid AS seq,conversation_id AS cid,json FROM turns WHERE rowid<? AND conversation_id IN (SELECT value FROM json_each(?)) ORDER BY rowid DESC LIMIT 41');
  const turns=[];
  let next=0,last=0;
  for(const row of stmt.iterate(before||Number.MAX_SAFE_INTEGER,JSON.stringify([...related.keys()]))){
    if(turns.length>=40){next=last;break;}
    last=Number(row.seq);
    const c=related.get(String(row.cid));
    if(!c)continue;
    const turn=JSON.parse(String(row.json)) as Turn;
    if(turn.conversationId!==c.id||turn.hidden)continue;
    const checkout=byPath.get(key(c.project));
    const files=new Set<string>();
    let clipped=false, count=0, answer='';
    function inspect(blocks:TurnBlock[],nested=false){
      for(const b of blocks){
        if(b.kind==='subagent'){inspect(b.childTurns as TurnBlock[],true);continue;}
        if(b.kind==='text'&&!nested&&b.text.trim())answer=b.text.trim().slice(0,220);
        if(b.kind==='tool')count++;
        // Old tool payloads are untyped JSON. Only a named file field is a history edge.
        const path=b.kind==='change'?b.change.path:
          b.kind==='tool'&&b.status==='done'&&['read','write','edit'].includes(b.name)&&
          b.args!==null&&typeof b.args==='object'&&'path'in b.args ? b.args.path : null;
        if(typeof path!=='string'||!path)continue;
        if(files.size<256&&path.length<=1024)files.add(path);else clipped=true;
      }
    }
    inspect(turn.blocks);
    turns.push({id:turn.id,conversationId:c.id,project:c.project,title:turn.userText.slice(0,150),answer,
      startedAt:turn.startedAt,status:turn.undone?'undone':turn.status,...lineage(checkout),
      parent:turn.versionOf||turn.parentTurnId,files:[...files],clipped,count});
  }
  return {scope,turns,next};
}
