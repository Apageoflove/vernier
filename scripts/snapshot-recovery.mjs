// Offline, same-build desktop backups. The pinned manifest is the only source of member names.
import {createHash,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {statfsSync,closeSync,fstatSync,fsyncSync,lstatSync,mkdirSync,openSync,readFileSync,readSync,
  readdirSync,realpathSync,renameSync,writeFileSync,writeSync} from 'node:fs';
import {dirname,join,relative,resolve,sep} from 'node:path';
import {pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
import {setImmediate as yieldLoop} from 'node:timers/promises';
import {deflateRaw,inflateRaw} from 'node:zlib';
import {generationSpace} from './generation-space.mjs';
import {inventory} from './snapshot-launch.mjs';

const installation=resolve('F:/harness/trutina-launcher');
const scratch=resolve('E:/agent/codex/tmp/trutina-e163');
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const deflate=promisify(deflateRaw),inflate=promisify(inflateRaw);
const sealLimit=16*1024*1024; // Same limit as SnapshotLauncher.Match for the two sealed files.
const usage='node scripts/snapshot-recovery.mjs backup|restore|verify ID MANIFEST_SHA MODULE_SHA [ARCHIVE_SHA]';

/** All path-forming input is an exact lower-case digest, even in fixture mode. */
function request(args) {
  const [action,id,manifest,module,archive]=args;
  if(!['backup','verify','restore'].includes(action)||args.length<4||args.length>5||
    (action==='restore'&&!archive)||(action==='backup'&&archive!==undefined)||
    !args.slice(1).every(s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s)))throw Error(usage);
  const header=Buffer.from(['TRUTINA-PACK-1',id,manifest,module,''].join('\n'),'ascii');
  return {action,id,manifest,module,archive,header};
}

/** Reject links, aliased paths, special devices and type mismatches. Only ENOENT means absent. */
function inspect(path,dir=false) {
  const st=lstatSync(path,{throwIfNoEntry:false,bigint:true});
  if(!st)return;
  if(st.isSymbolicLink()||realpathSync.native(path)!==path||(dir?!st.isDirectory():!st.isFile()||st.nlink!==1n))
    throw Error('Unsafe or linked path: '+path);
  return st;
}

/** Check every ancestor separately. A missing directory is created only under a verified parent. */
function directory(path,create=false) {
  const chain=[];
  for(let current=path;;current=dirname(current)){
    chain.push(current);
    if(current===dirname(current))break;
  }
  for(const part of chain.reverse()){
    if(inspect(part,true))continue;
    if(!create)throw Error('Missing directory: '+part);
    mkdirSync(part);
    if(!inspect(part,true))throw Error('Directory creation failed: '+part);
  }
}

/** Pin a plain file descriptor and verify it still identifies the checked file. */
function openPlain(path,flags='r') {
  const st=inspect(path);
  if(flags==='r'&&!st)throw Error('Missing file: '+path);
  const fd=openSync(path,flags);
  try{
    const actual=fstatSync(fd,{bigint:true}),current=inspect(path);
    if(!actual.isFile()||actual.nlink!==1n||!current||actual.dev!==current.dev||actual.ino!==current.ino||
      (st&&(st.dev!==actual.dev||st.ino!==actual.ino)))throw Error('File identity changed: '+path);
    return fd;
  }catch(error){closeSync(fd);throw error;}
}

/** Bound metadata before parsing and verify the exact bytes against an independently provided pin. */
function bytesOf(member) {
  const fd=openPlain(member.path);
  try{
    const length=fstatSync(fd).size;
    if(member.size==null?length>sealLimit:length!==member.size)throw Error('Wrong size: '+member.name);
    const bytes=readFileSync(fd);
    if(bytes.length!==length||sha(bytes)!==member.hash)throw Error('SHA-256 mismatch: '+member.name);
    return bytes;
  }finally{closeSync(fd);}
}

/** Keep the manifest and module in fixed positions. The pack carries no independent filenames. */
function layout(root,pin) {
  const {id}=pin;
  const installed=join(root,'generations',id);
  const member=(name,hash,size)=>({name,path:join(root,name),hash,size});
  const manifest=member('manifests/'+id+'.json',pin.manifest);
  const module=member('modules/'+id+'.deflate',pin.module);
  const pack=join(root,'recovery',id+'.pack');
  /** Reuse launcher validation before resolving any manifest-controlled segment. */
  function members(bytes) {
    const metadata=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
    inventory(metadata,id);
    const files=metadata.files.map(({name,size,hash})=>{
      const item=member('generations/'+id+'/'+name,hash,size);
      if(relative(installed,item.path)!==name.split('/').join(sep))throw Error('Invalid inventory path');
      return item;
    });
    return [manifest,module,...files];
  }
  return {root,pin,installed,manifest,module,pack,members};
}

/** Compare exact directory membership, including empty subdirectories and Windows case aliases. */
async function audit(site,members,repair=false) {
  const expected=new Map(),changes=[];
  const folders=new Set([site.installed]);
  for(const item of members.slice(2)){
    expected.set(item.path,item);
    for(let parent=dirname(item.path);!folders.has(parent);parent=dirname(parent))folders.add(parent);
  }
  for(const path of [dirname(site.manifest.path),dirname(site.module.path),site.installed])directory(path);
  let visited=0;
  /** Never follow an unlisted or linked child to decide what to repair. */
  async function walk(folder){
    if(!inspect(folder,true))throw Error('Missing generation directory');
    for(const name of readdirSync(folder)){
      const file=join(folder,name);
      if(folders.has(file))await walk(file);
      else if(!expected.has(file))throw Error('Unexpected generation path: '+file);
      if(++visited%128===0)await yieldLoop();
    }
  }
  await walk(site.installed);
  for(const item of members){
    const st=inspect(item.path);
    if(st){
      try{bytesOf(item);}
      catch(error){
        // I/O errors, permission failures and link changes are not recoverable checksum damage.
        if(!repair||!/^Wrong size: |^SHA-256 mismatch: /.test(error.message))throw error;
        changes.push({item,st});
      }
    }else if(!repair)throw Error('Missing member: '+item.name);
    else changes.push({item});
    if(++visited%64===0)await yieldLoop();
  }
  return changes;
}

/** Hash and emit each frame as it is written, including short filesystem writes. */
function emit(fd,digest,bytes){
  let count=0;
  while(count<bytes.length){
    const written=writeSync(fd,bytes,count,bytes.length-count);
    if(!written)throw Error('Short archive write');
    count+=written;
  }
  digest.update(bytes);
}

/** Budget for the expanded bytes, even when the last archive compressed well.
 * The manifest and backend bundle have independent, bounded size limits. */
function checkSpace(site,members) {
  if(!members.length)return;
  const entries=members.map(({name,size})=>({name,size:size??sealLimit}));
  const quote=generationSpace(entries,statfsSync(site.root,{bigint:true}));
  if(!quote.fits)throw Error('快照空间不足，需 '+quote.required+' 字节，可用 '+quote.free+' 字节，未自动清理');
}

/** Compress one member at a time. Progress also covers the initial filesystem validation pass. */
async function backup(site,members,progress){
  const digest=createHash('sha256');
  let done=0,phase='verify';
  const report=()=>progress({phase,done,total:members.length});
  const timer=setInterval(report,5000);
  try{
    report();
    await audit(site,members);
    checkSpace(site,members);
    directory(dirname(site.pack),true);
    const fd=openPlain(site.pack,'wx');
    try{
      phase='compress';
      emit(fd,digest,site.pin.header);
      for(const item of members){
        const data=bytesOf(item);
        const packed=await deflate(data,{level:6});
        const frame=Buffer.alloc(16);
        frame.writeBigUInt64LE(BigInt(data.length),0);frame.writeBigUInt64LE(BigInt(packed.length),8);
        emit(fd,digest,frame);emit(fd,digest,packed);
        done++;
      }
      fsyncSync(fd);
    }finally{closeSync(fd);}
    report();
    return {archive:site.pack,archiveSha:digest.digest('hex'),members:done};
  }finally{clearInterval(timer);}
}

/** Read an exact bounded interval on the same open pack. */
function readAt(fd,position,length){
  const buffer=Buffer.allocUnsafe(length);
  for(let offset=0;offset<length;){
    const n=readSync(fd,buffer,offset,length-offset,position+offset);
    if(!n)throw Error('Truncated recovery pack');
    offset+=n;
  }
  return buffer;
}

/** Authenticate the whole archive before interpreting any untrusted frame lengths. */
async function authenticate(fd,site){
  const size=fstatSync(fd).size,digest=createHash('sha256');
  for(let pos=0;pos<size;pos+=1024*1024){
    digest.update(readAt(fd,pos,Math.min(1024*1024,size-pos)));
    if(pos%(32*1024*1024)===0)await yieldLoop();
  }
  if(digest.digest('hex')!==site.pin.archive)throw Error('Archive SHA-256 mismatch');
  if(!site.pin.header.equals(readAt(fd,0,site.pin.header.length)))throw Error('Wrong archive format, version or seals');
  return size;
}

/** Bound inflation by the trusted manifest and require exactly one deflate stream per frame. */
async function decode(fd,record) {
  const {item,start,length,size}=record;
  const {buffer,engine}=await inflate(readAt(fd,start,length),{maxOutputLength:Math.max(1,size),info:true});
  if(engine.bytesWritten!==length||buffer.length!==size||sha(buffer)!==item.hash)
    throw Error('Invalid recovery member: '+item.name);
  return buffer;
}

/** Validate all members before exposing a single repair, rejecting extra bytes or extra frames. */
async function validate(fd,site){
  const end=await authenticate(fd,site);
  let position=site.pin.header.length,members=[site.manifest];
  const frames=new Map();
  for(let i=0;i<members.length;i++){
    const item=members[i],header=readAt(fd,position,16);
    position+=16;
    const size=Number(header.readBigUInt64LE()),length=Number(header.readBigUInt64LE(8));
    if(!Number.isSafeInteger(size)||!Number.isSafeInteger(length)||!length||length>end-position||
      (item.size==null?size>sealLimit:size!==item.size)||length>size*1.01+65536)throw Error('Invalid recovery frame length');
    const record={item,start:position,length,size};
    const data=await decode(fd,record);
    if(i===0)members=site.members(data);
    frames.set(item,record);
    position+=length;
  }
  if(position!==end)throw Error('Unexpected recovery pack contents');
  return {members,frames};
}

/** Hold the launcher's named mutex for the entire repair. Refuse writes if process enumeration fails. */
async function withWindowsGate(run) {
  if(process.platform!=='win32')throw Error('Windows is required for desktop restoration');
  const command=String.raw`
    $ErrorActionPreference='Stop'
    $mutex=[Threading.Mutex]::new($false,'Local\Trutina.ImmutableLaunch')
    if(!$mutex.WaitOne(0)){exit 2}
    try {
      while([Console]::ReadLine() -eq 'CHECK'){
        $apps=[Diagnostics.Process]::GetProcessesByName('trutina')
        try { if($apps.Length -ne 0){exit 3} }
        finally { foreach($app in $apps){$app.Dispose()} }
        [Console]::WriteLine('IDLE')
      }
    } finally { $mutex.ReleaseMutex();$mutex.Dispose() }
  `;
  const shell=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const child=spawn(shell,['-NoLogo','-NoProfile','-NonInteractive','-Command',command],
    {windowsHide:true,stdio:['pipe','pipe','ignore']});
  const reader=createInterface({input:child.stdout}),lines=reader[Symbol.asyncIterator]();
  const failure=new Promise(resolve=>{
    child.once('error',()=>resolve(null));
    child.stdin.once('error',()=>resolve(null));
    child.once('exit',()=>resolve(null));
  });
  /** Require a fresh idle response immediately before each file repair. */
  async function check(){
    let timer;
    const deadline=new Promise(resolve=>{timer=setTimeout(()=>resolve(null),8000);});
    try{
      if(child.exitCode!==null||!child.stdin.writable)throw Error('Desktop guard unavailable');
      child.stdin.write('CHECK\n');
      const response=await Promise.race([lines.next(),failure,deadline]);
      if(response?.value!=='IDLE')throw Error('Trutina is running, starting, or its idle state could not be verified');
    }finally{clearTimeout(timer);}
  }
  try{return await run(check);}
  finally{reader.close();child.stdin.end();}
}

/** Preflight every target before moving anything. Preserve damaged bytes in a fresh same-volume tree. */
async function repair(site,fd,members,frames,check){
  await check();
  const changes=await audit(site,members,true);
  checkSpace(site,changes.map(({item})=>item));
  const damaged=changes.filter(change=>change.st);
  const quarantine=damaged.length?join(site.root,'quarantine',site.pin.id,randomUUID()):null;
  await check();
  if(quarantine){
    directory(dirname(quarantine),true);
    mkdirSync(quarantine);
    directory(quarantine);
  }
  for(const {item,st} of changes){
    // Revalidate the bytes about to be written without retaining a whole desktop in RAM.
    const bytes=await decode(fd,frames.get(item));
    await check();
    directory(dirname(item.path),true);
    const current=inspect(item.path);
    if(st?(!current||current.dev!==st.dev||current.ino!==st.ino||current.ctimeNs!==st.ctimeNs||current.size!==st.size):!!current)
      throw Error('Recovery target changed: '+item.name);
    if(st){
      const destination=join(quarantine,item.name);
      directory(dirname(destination),true);
      if(inspect(destination))throw Error('Quarantine collision');
      renameSync(item.path,destination);
      const moved=inspect(destination);
      if(!moved||moved.ino!==st.ino||moved.dev!==st.dev)throw Error('Quarantine identity changed');
    }
    directory(dirname(item.path));
    const out=openPlain(item.path,'wx');
    try{writeFileSync(out,bytes);fsyncSync(out);}finally{closeSync(out);}
    bytesOf(item);
  }
  await audit(site,members);
  return {members:members.length,archiveSha:site.pin.archive,repaired:changes.length,quarantined:damaged.length,quarantine};
}

/** Verify either the installed generation alone or both the pinned pack and installed generation. */
async function execute(root,args,progress,gate){
  const pin=request(args),site=layout(root,pin);
  directory(site.root);
  if(!pin.archive){
    directory(dirname(site.manifest.path));
    const members=site.members(bytesOf(site.manifest));
    if(pin.action==='backup')return backup(site,members,progress);
    await audit(site,members);
    return {members:members.length};
  }
  directory(dirname(site.pack));
  const fd=openPlain(site.pack);
  try{
    const {members,frames}=await validate(fd,site);
    if(pin.action==='restore')return await gate(check=>repair(site,fd,members,frames,check));
    await audit(site,members);
    return {members:members.length,archiveSha:pin.archive};
  }finally{closeSync(fd);}
}

/** Keep the test seam local to isolated E: sibling directories, never an installation override. */
export function fixtureRecovery(root,args,guard=()=>{},progress=()=>{}){
  const base=resolve(root);
  if(process.platform!=='win32'||dirname(base)!==scratch||!/^recovery-fixture-[\w-]+$/.test(relative(scratch,base)))
    throw Error('Only E: microfixtures are accepted');
  return execute(base,args,progress,run=>run(guard));
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  try{
    const report=await execute(installation,process.argv.slice(2),event=>console.error(JSON.stringify(event)),withWindowsGate);
    console.log(JSON.stringify(report));
  }catch(error){console.error(error.message);process.exitCode=1;}
}
