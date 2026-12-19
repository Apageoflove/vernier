/** Only verified, bounded snapshots move from the NTFS job directory to the publication volume. */
import { createHash,randomUUID } from 'node:crypto';
import { closeSync,fstatSync,lstatSync,mkdirSync,openSync,readSync,realpathSync,renameSync,writeFileSync } from 'node:fs';
import { join,resolve,sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Job,Scope } from './job-coordinator.ts';

const mime={stl:'model/stl',glb:'model/gltf-binary',png:'image/png',mp4:'video/mp4',zip:'application/zip'};
type Format=keyof typeof mime;
type Artifact={id:string;jobId:string;plugin:Job['plugin'];format:Format;sha256:string;bytes:number;created:number};
const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const reject=():never=>{throw Object.assign(Error('作品不存在或完整性校验失败'),{status:404});};
const canonical=(file:string)=>realpathSync.native(file).toLowerCase()===resolve(file).toLowerCase();
const limit=64*1024*1024;

/** Hold one file descriptor across size, link, path, and content checks. No later path-based streaming. */
function snapshot(path:string,max:number){
  if(!canonical(path)||!lstatSync(path).isFile()) return reject();
  const fd=openSync(path,'r');
  try{
    const s=fstatSync(fd);
    if(!s.isFile()||s.nlink!==1||s.size<=0||s.size>max) return reject();
    const buf=Buffer.alloc(s.size);
    for(let i=0;i<buf.length;) {
      const n=readSync(fd,buf,i,buf.length-i,i);
      if(!n) return reject();
      i+=n;
    }
    const after=fstatSync(fd);
    if(after.size!==s.size||after.mtimeMs!==s.mtimeMs||!canonical(path)) return reject();
    return buf;
  }finally{closeSync(fd);}
}

/** Both files must be complete and re-read before the entry can be addressed by a client. */
export function createLibrary(db:DatabaseSync,dir:string){
  if(!/^f:[\\/]/i.test(dir)) return reject();
  mkdirSync(dir,{recursive:true});
  if(!canonical(dir)) return reject();
  db.exec('CREATE TABLE IF NOT EXISTS artifacts(id TEXT PRIMARY KEY,p TEXT,c TEXT,doc TEXT);CREATE INDEX IF NOT EXISTS byOwner ON artifacts(p,c)');
  function verified(root:string,path:string,expected:string){
    if(!/^e:[\\/]/i.test(root)||!canonical(root)||!resolve(path).toLowerCase().startsWith(resolve(root).toLowerCase()+sep)) return reject();
    const buf=snapshot(path,limit);
    if(sha(buf)!==expected) return reject();
    return buf;
  }
  function publish(job:Pick<Job,'project'|'conversationId'|'id'|'plugin'>,format:Format,data:Buffer):Artifact{
    if(!Object.hasOwn(mime,format)||!data.length||data.length>limit) return reject();
    const id=randomUUID();
    const entry:Artifact={id,jobId:job.id,plugin:job.plugin,format,bytes:data.length,sha256:sha(data),created:Date.now()};
    const doc=JSON.stringify(entry);
    const persist=(suffix:string,bytes:Buffer)=>{
      const name=join(dir,id+suffix),stage=name+'.partial';
      writeFileSync(stage,bytes,{flag:'wx',flush:true});
      if(!snapshot(stage,limit).equals(bytes)) reject();
      renameSync(stage,name);
      if(!snapshot(name,limit).equals(bytes)) reject();
    };
    persist('.'+format,data);
    persist('.json',Buffer.from(doc));
    db.prepare('INSERT INTO artifacts VALUES(?,?,?,?)').run(id,job.project,job.conversationId,doc);
    return entry;
  }
  function list(s:Scope):Artifact[]{
    return db.prepare('SELECT doc FROM artifacts WHERE p=? AND c=? ORDER BY rowid DESC LIMIT 150').all(s.project,s.conversationId)
      .map(row=>JSON.parse(String(row.doc)));
  }
  function read(s:Scope,id:string){
    const row=db.prepare('SELECT doc FROM artifacts WHERE id=? AND p=? AND c=?').get(id,s.project,s.conversationId);
    if(!row||!/^[0-9a-f-]{36}$/.test(id)) return reject();
    const entry:Artifact=JSON.parse(String(row.doc));
    if(entry.id!==id||!Object.hasOwn(mime,entry.format)||snapshot(join(dir,id+'.json'),4096).toString()!==row.doc) return reject();
    const data=snapshot(join(dir,id+'.'+entry.format),limit);
    if(data.length!==entry.bytes||sha(data)!==entry.sha256) return reject();
    return {data,entry,mime:mime[entry.format]};
  }
  return {read,list,publish,verified};
}
