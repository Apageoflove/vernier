/** Private to the interactive workbench. Never register the agenda as a model tool. */
import {DatabaseSync} from 'node:sqlite';
import {lstatSync, mkdirSync, existsSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';

function day(value:unknown):string {
  if(typeof value!=='string'||!/^\d{4}-\d\d-\d\d$/.test(value)||value<'1900-01-01'||value>'9998-12-31'||
     !Number.isFinite(Date.parse(value))||new Date(value).toISOString().slice(0,10)!==value) throw Error('日期无效');
  return value;
}
export function weekly(dir:string, body:Record<string,unknown>){
  const start=day(body.start);
  // Calendar labels come from the client. Offset in UTC so daylight saving never drops a day.
  const end=new Date(Date.parse(start)+6*86400000).toISOString().slice(0,10);
  const file=join(dir,'weekly.sqlite');
  mkdirSync(dir,{recursive:true});
  if(!lstatSync(dir).isDirectory())throw Error('计划目录无效');
  if(existsSync(file)){
    const stat=lstatSync(file);
    if(!stat.isFile()||stat.nlink!==1)throw Error('计划文件无效');
  }
  const db=new DatabaseSync(file);
  try{
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1200; CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, day TEXT NOT NULL, title TEXT NOT NULL, important INTEGER NOT NULL, done INTEGER NOT NULL, revision INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS agenda ON tasks(day)');
    db.exec(body.op==='list'?'BEGIN':'BEGIN IMMEDIATE');
    const range=[start,end];
    const id=typeof body.task==='string'?body.task:'';
    const rev=Number.isSafeInteger(body.revision)?Number(body.revision):-1;
    if(body.op==='add'||body.op==='edit'){
      const title=typeof body.title==='string'?body.title.trim():'';
      const date=day(body.day);
      if(!title||title.length>180||/[\x00-\x1f\x7f]/.test(title)||typeof body.important!=='boolean'||date<start||date>end)throw Error('请检查任务和日期');
      if(body.op==='add'){
        if(Number(db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE day BETWEEN ? AND ?').get(...range)?.n)>=250)throw Error('每周最多 250 项');
        db.prepare('INSERT INTO tasks VALUES(?,?,?,?,0,1)').run(randomUUID(),date,title,+body.important);
      }else if(!db.prepare('UPDATE tasks SET day=?,title=?,important=?,revision=revision+1 WHERE id=? AND revision=? AND day BETWEEN ? AND ?')
        .run(date,title,+body.important,id,rev,...range).changes)throw Error('任务已变化，请刷新');
    }else if(body.op==='check'||body.op==='remove'){
      const sql=body.op==='remove'?'DELETE FROM tasks':'UPDATE tasks SET done=1-done,revision=revision+1';
      if(!db.prepare(sql+' WHERE id=? AND revision=? AND day BETWEEN ? AND ?').run(id,rev,...range).changes)throw Error('任务已变化，请刷新');
    }else if(body.op!=='list')throw Error('计划操作无效');
    const tasks=db.prepare('SELECT id,day,title,important,done,revision FROM tasks WHERE day BETWEEN ? AND ? ORDER BY day,done,important DESC,rowid LIMIT 250').all(...range);
    db.exec('COMMIT');
    return tasks;
  }finally{db.close();}
}
