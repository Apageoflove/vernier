/** Operator-only project browsing and preview. Model tooling never invokes these functions. */
import {execFile,spawn} from 'node:child_process';
import {open,lstat,realpath} from 'node:fs/promises';
import {physicalEntries} from '../chat/native-engine.ts';
import {findGit,gitDirectoryArgs,inWorkZone,isPlatformAbsolute,isWindows,pathApi,samePath,whichSync} from '../platform.ts';
import {promisify} from 'node:util';
import {canonicalFile,redact} from '../security/policy.ts';
import {fileURLToPath} from 'node:url';
import {findPython,withProtectedFloor} from '../platform.ts';
import {localChromium} from './preview-chromium.ts';
import {documentPreview} from './document-preview.ts';
import {minimalChildEnv,childEnv} from '../chat/child-env.ts';

const run=promisify(execFile);
const sortNames=new Intl.Collator('zh-CN',{numeric:true});
const textLimit=64*1024, mediaLimit=32*1024*1024;
type Kind='text'|'image'|'audio'|'video'|'pdf'|'document'|'archive'|'binary';
type Preview={name:string;path:string;size:number;kind:Kind;mime:string;text?:string;truncated:boolean;inline:boolean;native:boolean;pages?:number};
type Entry={name:string;path:string;kind:'folder'|'file'};
const office=new Set(['.docx','.xlsx','.pptx']);
const native=new Set('.txt .csv .tsv .md .pdf .doc .docx .xls .xlsx .ppt .pptx .odt .ods .odp .rtf .png .jpg .jpeg .gif .bmp .webp .ico .tif .tiff .avif .heic .mp3 .wav .flac .ogg .m4a .mp4 .webm .mkv .mov .avi .zip .7z .rar'.split(' '));

/** Resolve a caller-selected workspace and a normal project-relative path. */
async function target(project:string,path:string) {
  if(typeof project!=='string'||!isPlatformAbsolute(project)||project.split(/[\\/]/).includes('..')||(isWindows&&/:/.test(project.slice(2)))||!inWorkZone(project))throw new Error('请选择受保护目录以外的本机项目');
  const root=pathApi.resolve(project);
  if(!samePath(await realpath(root),root)||!(await lstat(root)).isDirectory())throw new Error('项目须为实际目录');
  if(typeof path!=='string'||path.length>4000||pathApi.isAbsolute(path)||/^[\\/]/.test(path)||/[:\0]/.test(path))throw new Error('需要项目相对路径');
  const parts=path?path.split(/[\\/]/):[];
  for(const p of parts)if(!p||p==='.'||p==='..'||/[ .]$/.test(p)||/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(p))throw new Error('文件路径无效');
  const file=pathApi.join(root,...parts);
  if(pathApi.parse(root).root!==root&&parts.length)canonicalFile(root,file);
  if(!samePath(await realpath(file),file))throw new Error('不支持链接或重解析点');
  return {root,file,rel:parts.join('/'),stat:await lstat(file)};
}

/** List one directory, with deterministic directory-first pagination. */
export async function listFiles(project:string,path:string,offset=0){
  const t=await target(project,path);
  if(!t.stat.isDirectory()||!Number.isSafeInteger(offset)||offset<0)throw new Error('目录或偏移量无效');
  const entries:Entry[]=[];
  for(const item of await physicalEntries(t.file)){
    if(item.isSymbolicLink()||(!item.isDirectory()&&!item.isFile()))continue;
    entries.push({name:item.name,path:[t.rel,item.name].filter(Boolean).join('/'),kind:item.isDirectory()?'folder':'file'});
  }
  entries.sort((a,b)=>a.kind!==b.kind?(a.kind==='folder'?-1:1):sortNames.compare(a.name,b.name));
  return {path:t.rel,parent:t.rel?t.rel.split('/').slice(0,-1).join('/'):null,entries:entries.slice(offset,offset+150),nextOffset:offset+150<entries.length?offset+150:null};
}

/** Read a bounded prefix; a large file does not need to fit into memory. */
async function prefix(file:string, bytes:number){
  const fd=await open(file,'r');
  try{const buf=Buffer.alloc(bytes);const {bytesRead}=await fd.read(buf,0,bytes,0);return buf.subarray(0,bytesRead);}
  finally{await fd.close();}
}

/** Check signatures as well as extensions before granting a browser media MIME type. */
function mediaType(ext:string,b:Buffer):[Kind,string]|undefined{
  const ascii=(at:number,len:number)=>b.toString('latin1',at,at+len);
  if(ext==='.png'&&b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return ['image','image/png'];
  if(['.jpg','.jpeg'].includes(ext)&&b[0]===255&&b[1]===216&&b[2]===255)return ['image','image/jpeg'];
  if(ext==='.gif'&&/^GIF8[79]a$/.test(ascii(0,6)))return ['image','image/gif'];
  if(ext==='.webp'&&ascii(0,4)==='RIFF'&&ascii(8,4)==='WEBP')return ['image','image/webp'];
  if(ext==='.bmp'&&ascii(0,2)==='BM')return ['image','image/bmp'];
  if(ext==='.wav'&&ascii(0,4)==='RIFF'&&ascii(8,4)==='WAVE')return ['audio','audio/wav'];
  if(ext==='.flac'&&ascii(0,4)==='fLaC')return ['audio','audio/flac'];
  if(ext==='.ogg'&&ascii(0,4)==='OggS')return ['audio','audio/ogg'];
  if(ext==='.mp3'&&(ascii(0,3)==='ID3'||(b[0]===255&&(b[1]&224)===224)))return ['audio','audio/mpeg'];
  if(ascii(4,4)==='ftyp'&&['.mp4','.mov','.m4a','.avif'].includes(ext)){
    if(ext==='.avif')return ['image','image/avif'];
    if(ext==='.m4a')return ['audio','audio/mp4'];
    return ['video',ext==='.mov'?'video/quicktime':'video/mp4'];
  }
  if(ext==='.webm'&&b.subarray(0,4).toString('hex')==='1a45dfa3')return ['video','video/webm'];
  if(ext==='.pdf'&&ascii(0,5)==='%PDF-')return ['pdf','application/pdf'];
  return undefined;
}

/** Decode UTF-8 or BOM-marked UTF-16 and distinguish binary from plain text. */
function decode(buf:Buffer,truncated:boolean,legacy:boolean):string|undefined{
  const encoding=buf[0]===255&&buf[1]===254?'utf-16le':buf[0]===254&&buf[1]===255?'utf-16be':'utf-8';
  const candidates=legacy && encoding==='utf-8' ? [encoding,'gb18030'] : [encoding];
  for (const candidate of candidates) try{const s=new TextDecoder(candidate,{fatal:true}).decode(buf,{stream:truncated});
    if(/[\x00-\x08\x0e-\x1f]/.test(s))return undefined;
    return redact(s);
  }catch{continue;}
  return undefined;
}

/** Select a local preview according to verified type, size and the available decoder. */
export async function previewFile(project:string,path:string):Promise<Preview>{
  const t=await target(project,path);
  if(!t.stat.isFile())throw new Error('请选择普通文件');
  const ext=pathApi.extname(t.file).toLowerCase(), size=t.stat.size;
  const p:Preview={path:t.rel,name:pathApi.basename(t.file),size,kind:'binary',mime:'application/octet-stream',inline:false,truncated:false,native:native.has(ext)};
  const bytes=await prefix(t.file,Math.min(textLimit,size));
  const m=mediaType(ext,bytes);
  if(m){
    [p.kind,p.mime]=m;
    p.inline=size<=mediaLimit;
    if(p.kind==='pdf'&&p.inline){try{const meta=await documentPreview(t.file);p.pages=meta.pages;p.inline=Number.isSafeInteger(meta.pages)&&Number(meta.pages)>0;}catch{p.inline=false;p.text='PDF 可能受保护或已损坏。';}}
    return p;
  }
  if(office.has(ext)||ext==='.zip'){
    p.kind=office.has(ext)?'document':'archive';
    try{const info=await documentPreview(t.file);p.text=redact(info.text??'');p.truncated=!!info.truncated;p.inline=true;}
    catch{p.text='内容超过预览上限、受保护或格式不完整。';}
    return p;
  }
  const s=decode(bytes,size>bytes.length,/\.(?:txt|csv|md|tsv|log|ini|srt|c|h|cpp)$/i.test(ext));
  if(s!==undefined){p.kind='text';p.mime='text/plain';p.text=s;p.inline=true;p.truncated=size>bytes.length;}
  else {
    const sample=bytes.subarray(0,256);
    const lines=[];
    for(let i=0;i<sample.length;i+=16){
      const hex=Array.from(sample.subarray(i,i+16),b=>b.toString(16).padStart(2,'0')).join(' ');
      lines.push(i.toString(16).padStart(6,'0')+'  '+hex);
    }
    p.text='十六进制预览\n'+lines.join('\n');p.truncated=size>sample.length;
  }
  return p;
}

/** Render only the current conversation's selected file. The renderer receives bytes, never a project path. */
export async function previewHtml(project:string,path:string,roots:readonly string[]) {
  const protectedRoots=withProtectedFloor(roots);
  if(!inWorkZone(project,protectedRoots)||!inWorkZone(pathApi.resolve(project,path),protectedRoots))throw new Error('文件位于受保护目录');
  const t=await target(project,path);
  if(!t.stat.isFile()||!/^\.html?$/i.test(pathApi.extname(t.file)))throw new Error('请选择静态 HTML 文件');
  const fd=await open(t.file,'r');
  let bytes:Buffer, size:number;
  try {
    const stat=await fd.stat();
    if(!stat.isFile()||stat.dev!==t.stat.dev||stat.ino!==t.stat.ino||!samePath(await realpath(t.file),t.file))throw new Error('文件已变化，请重新选择');
    size=stat.size;
    bytes=Buffer.alloc(size>2_000_000 ? textLimit : size);
    const result=await fd.read(bytes,0,bytes.length,0);
    if(result.bytesRead!==bytes.length)throw new Error('文件已变化，请重新选择');
  } finally {await fd.close();}
  const text=decode(bytes,size>bytes.length,false);
  if(text===undefined)throw new Error('无法解码 HTML 文档');
  const source={name:pathApi.basename(t.file),path:t.rel,size,native:false,text:text.slice(0,textLimit),truncated:size>bytes.length || text.length>textLimit};
  if(size>2_000_000)return {...source,notice:'HTML 可视化预览上限为 2 MB，当前显示源码。'};
  const python=findPython();
  if(!python)return {...source,notice:'缺少本地预览运行时，当前显示源码。'};
  const helper=fileURLToPath(new URL('../plugins/local-ui/local_page.py',import.meta.url));
  const executable=localChromium();
  const env:NodeJS.ProcessEnv=minimalChildEnv({SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,PATH:process.env.PATH,HOME:process.env.HOME,PLAYWRIGHT_BROWSERS_PATH:process.env.PLAYWRIGHT_BROWSERS_PATH});
  const jpeg=await new Promise<string>((resolve)=>{
    const child=execFile(python,['-I','-B',helper,...(executable?[executable]:[])],{env,cwd:pathApi.dirname(helper),windowsHide:true,timeout:15000,maxBuffer:2_000_000},(error,stdout)=>{
      resolve(error ? '' : stdout);
    });
    child.stdin?.on('error',()=>{});
    child.stdin?.end(text,'utf8');
  });
  return jpeg ? {...source,jpeg} : {...source,notice:'静态渲染失败，当前显示源码。请检查本地 Playwright 和 Chromium。'};
}

/** Only the operator can export an ordinary project file. Recheck identity on the opened handle. */
export async function downloadFile(project:string,path:string,roots:readonly string[]){
  const protectedRoots=withProtectedFloor(roots);
  if(!inWorkZone(project,protectedRoots)||!inWorkZone(pathApi.resolve(project,path),protectedRoots))throw new Error('文件位于受保护目录');
  const t=await target(project,path);
  if(!t.stat.isFile()||t.stat.nlink!==1||t.stat.size>64*1024*1024)
    throw new Error('下载仅支持 64 MB 以内的普通文件。可在文件管理器中定位原件。');
  const file=await open(t.file,'r');
  try{
    const stat=await file.stat();
    if(!stat.isFile()||stat.dev!==t.stat.dev||stat.ino!==t.stat.ino||stat.nlink!==1||
       stat.size!==t.stat.size||!samePath(await realpath(t.file),t.file))throw new Error('文件已变化，请重新选择');
    const bytes=Buffer.alloc(stat.size);
    for(let at=0;at<bytes.length;){
      const part=await file.read(bytes,at,bytes.length-at,at);
      if(!part.bytesRead)throw new Error('下载期间文件已变化');
      at+=part.bytesRead;
    }
    const end=await file.stat();
    if(end.size!==stat.size||end.mtimeMs!==stat.mtimeMs||end.ctimeMs!==stat.ctimeMs)throw new Error('下载期间文件已变化');
    return bytes;
  }finally{await file.close();}
}

/** Return media bytes or a rendered PDF page, exclusively through the authenticated POST. */
export async function mediaFile(project:string,path:string,page=1){
  const t=await target(project,path);
  if(!t.stat.isFile()||t.stat.size>mediaLimit||!Number.isSafeInteger(page)||page<1)throw new Error('不支持内嵌该文件');
  const header=await prefix(t.file,32), format=mediaType(pathApi.extname(t.file).toLowerCase(),header);
  if(!format)throw new Error('媒体签名不匹配');
  if(format[0]==='pdf'){
    const frame=await documentPreview(t.file,page);
    if(!frame.png)throw new Error('PDF 页面预览失败');
    return {mime:'image/png',bytes:Buffer.from(frame.png,'base64')};
  }
  const bytes=await prefix(t.file,t.stat.size);
  if(mediaType(pathApi.extname(t.file).toLowerCase(),bytes)?.[1]!==format[1])throw new Error('文件已变化，请刷新');
  return {mime:format[1],bytes};
}

/** Explicit local operator action. Executables and scripts can only be located in Explorer. */
export async function openLocalFile(project:string,path:string,mode:string){
  const t=await target(project,path);
  if(!t.stat.isFile())throw new Error('请选择文件');
  const base:NodeJS.ProcessEnv={};
  for(const key of ['SystemRoot','WINDIR','ProgramFiles','ProgramFiles(x86)','HOME','USERPROFILE','APPDATA','LOCALAPPDATA','PATH']){
    if(process.env[key])base[key]=process.env[key];
  }
  const env:NodeJS.ProcessEnv=childEnv(base,{ZH_FILE:t.file});
  if(!isWindows){
    if(mode!=='reveal'&&!(mode==='open'&&native.has(pathApi.extname(t.file).toLowerCase())))throw new Error('请选择在文件管理器中定位此文件');
    const opener=whichSync(['xdg-open']);
    if(!opener)throw new Error('未找到 xdg-open');
    // xdg-open cannot select a file, so revealing opens the containing folder.
    const child=spawn(opener,[mode==='reveal'?pathApi.dirname(t.file):t.file],{shell:false,detached:true,stdio:'ignore',env:childEnv(process.env)});
    await new Promise<void>((ok,fail)=>{child.once('spawn',()=>{child.unref();ok();});child.once('error',fail);});
    return {opened:true,mode};
  }
  const windows=process.env.SystemRoot||'C:/Windows';
  if(mode==='reveal'){
    const child=spawn(pathApi.join(windows,'explorer.exe'),['/select,'+t.file],{shell:false,detached:true,stdio:'ignore',env});
    await new Promise<void>((ok,fail)=>{child.once('spawn',()=>{child.unref();ok();});child.once('error',fail);});
  }else if(mode==='open'&&native.has(pathApi.extname(t.file).toLowerCase())){
    const cmd="$ErrorActionPreference='Stop'; $p=[Diagnostics.ProcessStartInfo]::new(); $p.UseShellExecute=$true; $p.Verb='open'; $p.FileName=$env:ZH_FILE; [void][Diagnostics.Process]::Start($p)";
    await run(pathApi.join(windows,'System32/WindowsPowerShell/v1.0/powershell.exe'),['-NoProfile','-NonInteractive','-Command',cmd],{shell:false,windowsHide:true,timeout:7000,env});
  }else throw new Error('请选择在资源管理器中定位此文件');
  return {opened:true,mode};
}

export async function projectBranch(project:string){
  const {root}=await target(project,'');
  const executable=findGit();
  if(!executable)throw new Error('未找到 Git');
  try {
    const {stdout}=await run(executable,[...gitDirectoryArgs(root),'symbolic-ref','--quiet','--short','HEAD'],{cwd:root,encoding:'utf8',windowsHide:true,timeout:6000,env:childEnv({SystemRoot:process.env.SystemRoot},{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:isWindows?'NUL':'/dev/null',LC_ALL:'C'})});
    return {branch:stdout.trim()};
  } catch(error) {
    const failure=error as {code?:number;stderr?:string};
    if(failure.code===1)return {branch:'分离 HEAD'};
    if(/not a git repository/i.test(String(failure.stderr)))return {branch:null};
    throw new Error('未能确认当前分支');
  }
}

/** Read repository diffs only for the selected directory, without configured external diff drivers. */
export async function projectDiff(project:string){
  const {root}=await target(project,'');
  if (!await lstat(pathApi.join(root,'.git')).catch(() => null)) return {repository:false,staged:'',unstaged:'',untracked:[],truncated:false};
  const fixed=['--no-pager','--literal-pathspecs',...gitDirectoryArgs(root),'-c','core.fsmonitor=false','-c','color.ui=false','-c','core.quotePath=false'];
  const executable=findGit();
  if(!executable)throw new Error('未找到 Git');
  const env=childEnv({SystemRoot:process.env.SystemRoot,HOME:process.env.HOME},{GIT_CEILING_DIRECTORIES:pathApi.dirname(root),GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:isWindows?'NUL':'/dev/null',GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0'});
  const git=async(args:string[])=>{
    try{const r=await run(executable,[...fixed,...args],{cwd:root,env,encoding:'utf8',windowsHide:true,timeout:6000,maxBuffer:2*1024*1024});return {text:r.stdout,cut:false};}
    catch(error){const e=error as Error&{code?:string;stdout?:string;stderr?:string};
      if(e.code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER')return {text:String(e.stdout??''),cut:true};
      throw e;
    }
  };
  try{await git(['rev-parse','--show-toplevel']);}
  catch(error){if(/not a git repository/i.test(String((error as {stderr?:string}).stderr)))return {repository:false,staged:'',unstaged:'',untracked:[],truncated:false};throw new Error('无法读取 Git 仓库');}
  const filter=await git(['config','--name-only','--get-regexp','^filter\\..*\\.(clean|process)$']).catch(e=>{if(e.code===1)return {text:'',cut:false};throw e;});
  if(filter.cut)throw new Error('Git 过滤器配置超过上限');
  for(const k of filter.text.split(/\r?\n/).filter(Boolean)){fixed.push('-c',k+'=','-c',k.replace(/\.(clean|process)$/i,'.required')+'=false');}
  const args=['--no-ext-diff','--no-textconv','--relative','--ignore-submodules=all','--no-renames'];
  const [st,un,other]=await Promise.all([git(['diff','--cached',...args,'--','.']),git(['diff',...args,'--','.']),git(['ls-files','--others','--exclude-standard','-z','--','.'])]);
  const limit=180000;
  const names=other.text.split('\0').filter(Boolean);
  return {repository:true,staged:redact(st.text.slice(0,limit)),unstaged:redact(un.text.slice(0,limit)),untracked:names.slice(0,300),truncated:st.cut||un.cut||other.cut||st.text.length>limit||un.text.length>limit||names.length>300};
}
