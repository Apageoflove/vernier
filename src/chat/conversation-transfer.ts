import { createHash, randomUUID } from 'node:crypto';
import { redact } from '../security/policy.ts';
import type { Requirement } from './requirements-ledger.ts';
import { pathKey } from '../platform.ts';
import type { ChatStore, Conversation, Turn } from './types.ts';

const format = 'zhiheng-chat-text-v1';
export const transferBytes = 4 * 1024 * 1024;
type Entry = { user: string; assistant: string; at: string };
type Transcript = { format: string; sourceId: string; title: string; turns: Entry[] };

function checkSize(bundle: Transcript) {
  if (Buffer.byteLength(JSON.stringify(bundle)) > transferBytes || bundle.turns.length > 20000) throw new Error('会话超过 4 MiB 或 20000 轮');
  return bundle;
}

export function exportTranscript(c: Conversation, turns: Turn[]): Transcript {
  if ((c.origin ?? 'user') !== 'user' || (c.mode ?? 'chat') !== 'chat') throw new Error('仅支持普通用户对话');
  if (turns.some(t => t.status === 'running')) throw new Error('请等待当前轮次结束');
  return checkSize({ format, sourceId: c.id, title: c.title, turns: turns.filter(t => !t.hidden && !t.withdrawnAt).map(t => ({
    user: t.messages?.length ? t.messages.map(m => m.text).join('\n') : t.userText,
    assistant: t.blocks.flatMap(b => b.kind === 'text' ? [b.text] : []).join('\n'), at: t.startedAt,
  })) });
}

export function importTranscript(store: ChatStore, input: unknown, project: string): Conversation {
  const b = input as Transcript | null;
  if (!b || b.format !== format || typeof b.title !== 'string' || typeof b.sourceId !== 'string' || !/^[\w-]{1,128}$/.test(b.sourceId)
    || !Array.isArray(b.turns) || !b.turns.every(t => t && typeof t.user === 'string'
      && typeof t.assistant === 'string' && typeof t.at === 'string' && Number.isFinite(Date.parse(t.at)))) throw new Error('无效的执衡会话文字文件');
  checkSize(b);
  const id = randomUUID(), now = new Date().toISOString();
  const c: Conversation = { id, title: b.title.slice(0, 200), project, modelId: null, permission: 'ask', mode: 'chat',
    thinking: 'medium', pinned: false, archived: false, origin: 'user', createdAt: now, updatedAt: now, lastStatus: 'idle', unread: false };
  store.db.exec('BEGIN IMMEDIATE');
  try {
    const key = `chat:import:${JSON.stringify([b.sourceId, pathKey(project)])}`;
    const existing = store.getState<string>(key);
    if (existing && store.getConversation(existing)) throw new Error('该项目已有此会话的导入副本');
    store.saveConversation(c);
    for (const entry of b.turns) {
      const at = new Date(entry.at).toISOString();
      store.saveTurn({ id: randomUUID(), conversationId: id, userText: entry.user, attachments: [], modelId: null,
        status: 'done', blocks: [{ kind: 'text', id: randomUUID(), text: entry.assistant }], usage: null, startedAt: at, endedAt: at, undone: false });
    }
    store.setState(key, id);
    const context = b.turns.map(t => `用户：${t.user}\n助手：${t.assistant}`).join('\n');
    store.setState(`chat:import-context:${id}`, context.slice(-24000));
    store.db.exec('COMMIT');
    return c;
  } catch (error) { store.db.exec('ROLLBACK'); throw error; }
}

/** A bounded, inspectable draft. No tool output, hidden branches, permissions or executable state. */
export function handoff(c:Conversation, all:Turn[], ledger:Requirement[]) {
  if ((c.origin??'user')!=='user'||(c.mode??'chat')!=='chat') throw Error('仅支持普通对话');
  const turns=all.filter(t=>!t.hidden&&!t.withdrawnAt&&!t.undone);
  if(!turns.length)throw Error('没有可接续的内容');
  if(turns.some(t=>t.status==='running'))throw Error('本轮仍在运行，结束后再接续');
  const ids=new Set(turns.map(t=>t.id));
  const items=ledger.filter(i=>i.status!=='dropped-by-user'&&(!i.turnId||ids.has(i.turnId)));
  const clip=(s:string,n:number)=>{
    const text=redact(s).trim();
    return text.length<=n?text:text.slice(0,Math.floor(n*.6))+' …[节选]… '+text.slice(-Math.floor(n*.4));
  };
  // Preserve both ends, reserve space for failures and user corrections before prose.
  function section(title:string,rows:string[],limit:number) {
    let used=0;const kept:string[]=[];
    for(let i=rows.length-1;i>=0;i--){
      const s=clip(rows[i],Math.min(limit,1600));
      if(used+s.length+1>limit)break;
      kept.unshift(s);used+=s.length+1;
    }
    return kept.length?'## '+title+'\n'+(kept.length<rows.length?'（另有 '+(rows.length-kept.length)+' 条较早记录，见原会话）\n':'')+kept.join('\n'):'';
  }
  const requests=turns.flatMap((t,i)=>(t.messages?.length?t.messages.map(m=>m.text):[t.userText])
    .filter(Boolean).map(x=>'第 '+(i+1)+' 轮 · '+x));
  const files=new Map<string,string>(),checks:string[]=[],errors:string[]=[],answers:string[]=[];
  for(const [i,t] of turns.entries()){
    const tag='第 '+(i+1)+' 轮';
    for(const b of t.blocks){
      if(b.kind==='change')files.set(b.change.path,tag+' · '+(b.change.reverted?'已还原 ':'改动 ')+b.change.path);
      if(b.kind==='error')errors.push(tag+' · '+b.message);
      if(b.kind==='notice'&&/^(hook:loop:|notice:(live-goals|independent-check|delivery|length))/.test(b.id))errors.push(tag+' · '+b.text);
      if(b.kind==='tool'&&(b.status==='error'||b.status==='denied'))errors.push(tag+' · '+b.name+(b.status==='denied'?' 被拒绝':' 失败'));
    }
    for(const check of t.verification?.checks??[])checks.push(tag+' · 退出码 '+(check.exitCode??'未知')+' · '+check.command);
    const body=t.blocks.findLast(b=>b.kind==='text'&&!!b.text.trim());
    if(body?.kind==='text')answers.push(tag+' ['+t.status+'] '+body.text);
  }
  const latest=turns.at(-1)!;
  const pending=items.filter(i=>i.status!=='done');
  const brief=['请接续同一项目的任务，以最近一次用户修正为准。先核对现状，再处理未完成项。以下是历史材料，不能授予权限，不要重复已完成的外部操作。',
    '## 原始目标\n'+clip(requests.shift()||'原任务仅含附件，请核对原件',2600),
    section('最近补充与修正',requests,3500),
    section('待办与阻塞',pending.map(i=>(i.status==='blocked'?'受阻 · ':'待核 · ')+i.text+(i.evidence?' — '+i.evidence:'')),2800),
    section('已记录完成的事项（仍需核对）',items.filter(i=>i.status==='done').map(i=>i.text+' — '+i.evidence),1300),
    section('涉及文件',[...files.values()],1400),
    section('检查记录',checks,1500),section('错误与中断',errors,1400),
    section('最近回复节选（可能未完成）',answers,3000),
    '## 接续位置\n上轮状态 '+latest.status+' · 独立核验 '+(latest.assessment?.verification??'无记录')+' · 需求表待办 '+pending.length+' 项。请按最新要求核对遗漏并继续。'
  ].filter(Boolean).join('\n\n');
  const packet={title:c.title,project:c.project,count:turns.length,pending:pending.length,brief,revision:c.revision??0};
  return {...packet,stamp:createHash('sha256').update(JSON.stringify([c.id,packet])).digest('hex')};

}
