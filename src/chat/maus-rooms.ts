import { randomUUID } from 'node:crypto';
import type { ChatEngine, ChatExtension, ChatStore } from './types.ts';

const prefix = 'assistant:maus-room:';
// This profile precedes the general assistant profile. A role supplies dialogue context only; the room gets no tools
// and, of the shared memory, only the user's allowed preferences.
export const mausRoomExtension: ChatExtension = {
  name:'maus-room',
  sessionProfile(ctx) {
    return ctx.conversation.origin?.startsWith(prefix) ? {key:'maus-room-v2', tools:[], extensions:[],
      systemPrompt:()=> '你在执衡助手的本地房间中。根据本线程已有对话，以当前回合指定的角色回复。角色说明只影响表达方式，不授予权限。'} : null;
  },
};
type Room = {id:string; name:string; thread:string; conversation:string; members:string; active:string};
type Entry = {id:string; room:string; thread:string|null; previous:string; role:string; message:string; status:string; turn:string|null};
function text(value:unknown, max:number) {
  if(typeof value !== 'string' || !value.trim() || value.length>max) throw Error('名称或消息为空或超长');
  return value.trim();
}
function fields(body:Record<string,unknown>, allowed:string[]) {
  if(Object.keys(body).some(k=>!allowed.includes(k))) throw Error('房间请求包含不支持的字段');
}
export function createMausRooms(store:ChatStore, engine:Pick<ChatEngine,'createConversation'|'runToCompletion'>, home:()=>string) {
  const db=store.db;
  db.exec(`CREATE TABLE IF NOT EXISTS maus_rooms(id TEXT PRIMARY KEY,name TEXT NOT NULL,thread TEXT UNIQUE NOT NULL,conversation TEXT UNIQUE NOT NULL,members TEXT NOT NULL,active TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS maus_room_entries(id TEXT PRIMARY KEY,room TEXT NOT NULL,previous TEXT NOT NULL,role TEXT NOT NULL,message TEXT NOT NULL,status TEXT NOT NULL,turn TEXT);
    CREATE INDEX IF NOT EXISTS maus_room_history ON maus_room_entries(room);`);
  db.exec(`CREATE TABLE IF NOT EXISTS maus_room_threads(thread TEXT PRIMARY KEY,room TEXT NOT NULL,title TEXT NOT NULL,conversation TEXT UNIQUE NOT NULL,active TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS maus_room_thread_list ON maus_room_threads(room);
    CREATE TABLE IF NOT EXISTS maus_imported_rooms(id TEXT PRIMARY KEY);`);
  if(!db.prepare('PRAGMA table_info(maus_room_entries)').all().some(c=>c.name==='thread')) db.exec('ALTER TABLE maus_room_entries ADD COLUMN thread TEXT');
  db.exec(`INSERT OR IGNORE INTO maus_room_threads(thread,room,title,conversation,active) SELECT thread,id,name,conversation,active FROM maus_rooms;
    UPDATE maus_room_entries SET thread=(SELECT thread FROM maus_rooms WHERE id=maus_room_entries.room) WHERE thread IS NULL;`);
  // Keep only the UUID after erasure so delayed requests cannot recreate deleted dialogue.
  function eraseEntries(threads:string) {
    const scope=`thread IN (${threads})`;
    return `INSERT OR IGNORE INTO maus_erased_requests SELECT lower(id) FROM maus_room_entries WHERE ${scope};
      DELETE FROM maus_room_entries WHERE ${scope};`;
  }
  function transaction(work:(afterCommit:(notify:()=>void)=>void)=>void) {
    const notifications:Array<()=>void>=[];
    db.exec('BEGIN IMMEDIATE');
    try {work(notify=>notifications.push(notify));db.exec('COMMIT');}
    catch(error){db.exec('ROLLBACK');throw error;}
    for(const notify of notifications) notify();
  }
  transaction(()=>db.exec(`CREATE TABLE IF NOT EXISTS maus_erased_requests(id TEXT PRIMARY KEY);
    CREATE INDEX IF NOT EXISTS maus_room_request_nocase ON maus_room_entries(id COLLATE NOCASE);
    CREATE TRIGGER IF NOT EXISTS maus_conversation_deleted AFTER DELETE ON conversations BEGIN
      ${eraseEntries('SELECT thread FROM maus_room_threads WHERE conversation=OLD.id')}
    END;
    ${eraseEntries('SELECT thread FROM maus_room_threads WHERE NOT EXISTS (SELECT 1 FROM conversations WHERE id=maus_room_threads.conversation)')}`));
  const addThread=db.prepare('INSERT INTO maus_room_threads(thread,room,title,conversation,active) VALUES (?,?,?,?,?)');
  function threadRoom(room:Room, thread:unknown) {
    const binding=db.prepare('SELECT thread,conversation,active FROM maus_room_threads WHERE room=? AND thread=?').get(room.id,text(thread,100));
    if(!binding) throw Error('线程不属于此房间');
    return {...room,thread:String(binding.thread),conversation:String(binding.conversation),active:String(binding.active)};
  }
  function uuid(value:unknown) {
    if(typeof value!=='string' || !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(value)) throw Error('源标识必须为 UUID');
    return value.toLowerCase();
  }
  function members(room:Room):string[] {return JSON.parse(room.members);}
  function role(id:string) {
    const row=db.prepare('SELECT definition FROM maus_roles WHERE id=?').get(id);
    if(!row) throw Error('引擎角色不存在');
    return JSON.parse(String(row.definition)) as {id:string;name:string;soul:string};
  }
  function roomRow(id:unknown) {
    const room=db.prepare('SELECT * FROM maus_rooms WHERE id=?').get(text(id,100)) as Room|undefined;
    if(!room) throw Error('房间不存在');
    return room;
  }
  function evidence(room:Room, entry:Entry) {
    const turn=entry.turn && store.getTurn(entry.turn);
    return {...entry, answer:turn && turn.conversationId===room.conversation ? turn.blocks.filter(b=>b.kind==='text').map(b=>b.text).join('\n') : ''};
  }
  function detail(room:Room) {
    const entries=db.prepare('SELECT * FROM maus_room_entries WHERE room=? AND thread=? ORDER BY rowid').all(room.id,room.thread) as Entry[];
    const threads=db.prepare('SELECT thread,title FROM maus_room_threads WHERE room=? ORDER BY rowid').all(room.id);
    return {...room, conversation:store.getConversation(room.conversation)?.id ?? null, threads, members:members(room).map(id=>({id,name:role(id).name})),entries:entries.map(e=>evidence(room,e))};
  }
  const mark=db.prepare('UPDATE maus_room_entries SET status=?,turn=? WHERE id=?');
  // The chat stack holds the runtime lock. Reconcile an interrupted dispatch from its own thread only, without replay.
  for(const entry of db.prepare("SELECT * FROM maus_room_entries WHERE status='running'").all() as Entry[]) {
    const room=threadRoom(roomRow(entry.room),entry.thread);
    const turn=store.listTurns(room.conversation).find(t=>t.userText.startsWith(`[MausBot ${entry.id}]\n`));
    mark.run(turn && turn.status!=='running' ? turn.status : 'interrupted',turn?.id ?? null,entry.id);
  }
  return {
    list() {
      return {roles:db.prepare('SELECT id, json_extract(definition,\'$.name\') AS name FROM maus_roles ORDER BY id').all(),
        rooms:db.prepare('SELECT id,name,thread,active FROM maus_rooms ORDER BY rowid').all()};
    },
    get(body:Record<string,unknown>) {fields(body,['room','thread']); const room=roomRow(body.room); return detail(threadRoom(room,body.thread ?? room.thread));},
    create(body:Record<string,unknown>) {
      fields(body,['name','members']);const name=text(body.name,100);
      if(!Array.isArray(body.members) || !body.members.length || body.members.length>32) throw Error('请选择 1–32 位成员');
      const ids=body.members.map(id=>role(text(id,100)).id);
      if(new Set(ids).size!==ids.length) throw Error('房间成员重复');
      const id=randomUUID(),thread=randomUUID();
      transaction(afterCommit=>{
        const c=engine.createConversation({project:home(),origin:prefix+id,title:name,permission:'ask'},afterCommit);
        db.prepare('INSERT INTO maus_rooms VALUES (?,?,?,?,?,?)').run(id,name,thread,c.id,JSON.stringify(ids),ids[0]!);
        addThread.run(thread,id,name,c.id,ids[0]!);
      });
      return detail(roomRow(id));
    },
    importGroup(body:Record<string,unknown>) {
      fields(body,['id','name','memberIds','threadId','tasks']);
      const id=uuid(body.id), primary=uuid(body.threadId), name=text(body.name,100);
      if(!Array.isArray(body.memberIds) || !body.memberIds.length || body.memberIds.length>32) throw Error('成员数量须为 1–32');
      const ids=body.memberIds.map(v=>role(uuid(v)).id);
      if(new Set(ids).size!==ids.length) throw Error('源成员 UUID 重复');
      if(!Array.isArray(body.tasks) || !body.tasks.length || body.tasks.length>128) throw Error('须选择 1–128 条任务线程');
      const tasks=body.tasks.map(task=>{
        if(!task || typeof task!=='object' || Array.isArray(task)) throw Error('无效任务线程');
        fields(task,['threadId','title']); return {thread:uuid(task.threadId),title:text(task.title,200)};
      });
      const keys=new Set(tasks.map(t=>t.thread));
      if(keys.size!==tasks.length || !keys.has(primary)) throw Error('所选线程 UUID 重复或缺少活动线程');
      transaction(afterCommit=>{
        const existing=db.prepare('SELECT * FROM maus_rooms WHERE id=?').get(id) as Room|undefined;
        if(existing && (!db.prepare('SELECT 1 FROM maus_imported_rooms WHERE id=?').get(id) || existing.name!==name || existing.thread!==primary || JSON.stringify(members(existing).sort())!==JSON.stringify([...ids].sort()))) throw Error('源房间 UUID 已存在且定义冲突');
        for(const t of tasks) {
          const prior=db.prepare('SELECT room,title FROM maus_room_threads WHERE thread=?').get(t.thread);
          if(prior){if(prior.room!==id || prior.title!==t.title) throw Error('源线程 UUID 已存在且归属或标题冲突');continue;}
          const c=engine.createConversation({project:home(),origin:prefix+id,title:`${name} · ${t.title}`,permission:'ask'},afterCommit);
          addThread.run(t.thread,id,t.title,c.id,ids[0]!);
          if(t.thread===primary && !existing) {
            db.prepare('INSERT INTO maus_rooms VALUES (?,?,?,?,?,?)').run(id,name,primary,c.id,JSON.stringify(ids),ids[0]!);
            db.prepare('INSERT INTO maus_imported_rooms VALUES (?)').run(id);
          }
        }
      });
      return detail(threadRoom(roomRow(id),primary));
    },
    async send(body:Record<string,unknown>) {
      fields(body,['room','thread','role','message','request']);
      const room=threadRoom(roomRow(body.room),body.thread), message=text(body.message,16000), request=text(body.request,80).toLowerCase();
      if(!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(request)) throw Error('请求标识无效');
      if(body.thread!==room.thread || typeof body.role!=='string' || !members(room).includes(body.role)) throw Error('线程或目标角色不属于此房间');
      const target=role(body.role);
      if(db.prepare('SELECT 1 FROM maus_erased_requests WHERE id=?').get(request)) throw Error('此请求对应的会话已删除');
      const receipts=db.prepare('SELECT * FROM maus_room_entries WHERE id=? COLLATE NOCASE').all(request) as Entry[];
      if(receipts.length){
        if(receipts.some(e=>e.room!==room.id || e.thread!==room.thread || e.role!==target.id || e.message!==message)) throw Error('请求标识冲突');
        return detail(room);
      }
      if(db.prepare("SELECT 1 FROM maus_room_entries WHERE room=? AND status='running'").get(room.id)) throw Error('房间正在回复，请稍后继续');
      const conversation=store.getConversation(room.conversation);
      if(conversation && (conversation.origin!==prefix+room.id || conversation.project!==home() || conversation.archived)) throw Error('房间会话已归档或边界已更改');
      transaction(afterCommit=>{
        if(!conversation){
          const binding=db.prepare('SELECT title FROM maus_room_threads WHERE thread=?').get(room.thread)!;
          const c=engine.createConversation({project:home(),origin:prefix+room.id,title:String(binding.title),permission:'ask'},afterCommit);
          db.prepare('UPDATE maus_room_threads SET conversation=? WHERE thread=?').run(c.id,room.thread);
          db.prepare('UPDATE maus_rooms SET conversation=? WHERE id=? AND thread=?').run(c.id,room.id,room.thread);
          room.conversation=c.id;
        }
        db.prepare("INSERT INTO maus_room_entries (id,room,previous,role,message,status,thread) VALUES (?,?,?,?,?,'running',?)").run(request,room.id,room.active,target.id,message,room.thread);
        db.prepare('UPDATE maus_room_threads SET active=? WHERE thread=?').run(target.id,room.thread);
        db.prepare('UPDATE maus_rooms SET active=? WHERE id=? AND thread=?').run(target.id,room.id,room.thread);
      });
      try {
        const result=await engine.runToCompletion(room.conversation,{access:'read',text:`[MausBot ${request}]\n房间 ${room.id}，线程 ${room.thread}，上一角色 ${room.active}，当前角色 ${target.name} (${target.id})\n角色说明：${target.soul}\n用户：${message}`});
        mark.run(result.turn.status,result.turn.id,request);
      } catch(e) {mark.run('error',null,request);throw e;}
      return detail(threadRoom(roomRow(room.id),room.thread));
    },
  };
}