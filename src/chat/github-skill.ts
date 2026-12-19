/** Read only a single publicly accessible GitHub subtree. Nothing is cloned or executed. */
import {createHash} from 'node:crypto';

export function skillAddress(input:string) {
  const raw=input.trim();
  if(!/^https:\/\/(?:github\.com|raw\.githubusercontent\.com)\//i.test(raw)||raw.length>2048||
    /\\|%(?:2f|5c|2e)|\/\.{1,2}(?:\/|$)/i.test(raw))throw Error('请粘贴 GitHub 仓库、技能目录或 SKILL.md 链接');
  const url=new URL(raw);
  const [owner,repo,...parts]=url.pathname.replace(/\/$/,'').slice(1).split('/').map(decodeURIComponent);
  if(!/^[\w-]+$/.test(owner||'') || !/^[\w.-]+$/.test(repo||'') || parts.some(x=>!x||/[\x00-\x1f]/.test(x)))throw Error('GitHub 地址无效');
  const kind=url.host==='github.com'?parts.shift():'raw';
  if(kind&&!['tree','blob','raw'].includes(kind))throw Error('需要仓库、tree、blob 或原始文件地址');
  const ref=parts.shift()||'HEAD';
  if(kind==='blob'||kind==='raw'){
    if(parts.pop()!=='SKILL.md')throw Error('请选择 SKILL.md');
  }
  return {owner,repo:repo.replace(/\.git$/,''),ref,path:parts.join('/')};
}

type Entry={path:string;type:string;mode:string;size:number;sha:string};
export async function githubSkill(source:string,request=fetch) {
  const {owner,repo,ref,path}=skillAddress(source);
  const base='https://api.github.com/repos/'+owner+'/'+repo;
  const signal=AbortSignal.timeout(20000);
  let budget=24*1024*1024;
  async function read(endpoint:string){
    const r=await request(base+endpoint,{redirect:'error',credentials:'omit',signal,headers:{Accept:'application/vnd.github+json','User-Agent':'Vernier-skills'}});
    if(!r.ok||!r.body)throw Error('GitHub 读取失败 ('+r.status+')，请确认仓库公开、分支和目录正确，或使用本地 ZIP');
    const chunks:Buffer[]=[];
    const reader=r.body.getReader();
    try{
      while(true){
        const {done,value}=await reader.read();if(done)break;
        budget-=value.byteLength;
        if(budget<0){await reader.cancel();throw Error('GitHub 响应超过大小上限')}
        chunks.push(Buffer.from(value));
      }
    }finally{reader.releaseLock()}
    return JSON.parse(Buffer.concat(chunks).toString());
  }
  const sha=(id:string)=>{if(!/^[0-9a-f]{40}$/.test(id))throw Error('GitHub 返回了无效的版本号');return id};
  const commit=await read('/commits/'+encodeURIComponent(ref));
  const tree=await read('/git/trees/'+sha(commit.commit.tree.sha)+'?recursive=1');
  if(tree.truncated||!Array.isArray(tree.tree))throw Error('目录不完整，请使用本地技能 ZIP');
  const prefix=path?path+'/':'';
  const selected:Entry[]=tree.tree.filter((x:Entry)=>x.path.startsWith(prefix)&&x.type!=='tree');
  if(!selected.some(x=>x.path===prefix+'SKILL.md'))throw Error('此目录未找到 SKILL.md，请复制具体技能目录的链接');
  if(selected.length>256||selected.some(x=>x.type!=='blob'||!/^100(644|755)$/.test(x.mode)||!Number.isSafeInteger(x.size)||x.size<0||x.size>1048576)
     ||selected.reduce((n,x)=>n+x.size,0)>8388608)throw Error('技能包含链接、子模块或超过文件限制');
  const files:[string,Buffer][]=[];
  // Content-addressed blobs prevent a branch change between lookup and installation.
  for(let i=0;i<selected.length;i+=4){
    await Promise.all(selected.slice(i,i+4).map(async entry=>{
      const body=await read('/git/blobs/'+sha(entry.sha));
      const data=Buffer.from(body.content,'base64');
      if(body.encoding!=='base64'||data.length!==entry.size||
          createHash('sha1').update('blob '+data.length+'\0').update(data).digest('hex')!==entry.sha)
        throw Error('GitHub 文件校验失败');
      files.push([entry.path.slice(prefix.length),data]);
    }));
  }
  return files;
}
