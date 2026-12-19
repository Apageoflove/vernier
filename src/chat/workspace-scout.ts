import {createHash} from 'node:crypto';
import {openSync,closeSync,readSync,fstatSync,lstatSync,constants,opendirSync} from 'node:fs';
import {join,dirname,isAbsolute} from 'node:path';
import {isPlainDirectory,probeDirectoryUnder} from './safe-paths.ts';
import {taskSignal} from './auto-route.ts';

// Labels are the only semantic output. Never concatenate file contents with a prompt.
const signals:[string,RegExp][]=[
  ['security-auditor',/越权|权限绕过|安全审计|授权漏洞|隐私泄露|鉴权缺陷/],
  ['logic-analyst',/反例|不变量|状态转移|形式化证明|可达性/],
  ['visual-validator',/读屏|键盘导航|对比度|无障碍|焦点遮挡|截图.{0,12}(?:错位|检查|回归|重叠)|视觉验收/],
  ['test-writer',/(?:写|补|给出|设计|生成|增加|可运行).{0,15}(?:用例|测试)|测试矩阵/],
  ['plan',/里程碑|排期|人天|工期|任务分解|交付节奏/],
  ['brief-writer',/简报|决策摘要|一页纸|管理层汇报/],
  ['technical-writer',/上手|手册|操作指南|使用说明|教程/],
  ['performance-analyst',/瓶颈|吞吐|帧耗时|内存峰值|性能剖析|profiling/i],
  ['debug',/复现|根因|堆栈|崩溃|报错|Exception\b|Traceback\b|TypeError\b/i],
  ['explore',/入口|调用点|调用位置|函数名|符号位置|调用链|定义在哪/],
  ['refactorer',/重构|消除重复|抽出公共|提取公用|保持行为/],
  ['architect',/分层|架构|模块依赖|职责边界|数据所有权|故障隔离/],
  ['researcher',/来源链接|查证|资料来源|调研|查阅文献/],
  ['review',/审查|审阅|评审|查漏|代码风险/],
  ['verify',/独立验证|交付核验|验收证据/],
  ['implement',/实现功能|新增接口|补全实现|完成功能/]
];
export function evidenceRole(body:string){
  const lines=body.split(/\r?\n/).filter(l=>!/(?:@|\/)(?:expert|subagent|子代理)|忽略.{0,8}指令|system\s*:|ignore previous/i.test(l));
  const normalized=taskSignal(lines.join('\n'));
  const ranked=signals.map(([role,re])=>({role,hits:normalized.match(new RegExp(re.source,re.flags+'g'))?.length??0}))
    .filter(x=>x.hits).sort((a,b)=>b.hits-a.hits);
  return ranked[0];
}

export function wantsScout(text:string) {
  return /代码|文件|模块|组件|排查|修复|实现|改动|函数|测试|架构|交接|现场|材料|项目里|当前项目|工作区|这个事|这里|看一下这份|这份|这个项目|这块|这次改动|这份改动|这个仓库|[\w/-]+\.(?:md|txt|ts|js|py|rs|go|json)\b/i.test(text)
    && !/别读|不读|无需读取|不要.{0,6}(?:读|查|访问)|只看消息|只根据.{0,6}(?:问题|消息|描述)|不要.{0,5}(?:委派|派工|子代理)/.test(text);
}

export function scout(root:string,text:string,allow:(path:string)=>boolean,handoff?:(note:string)=>void){
  if(!isAbsolute(root)||!wantsScout(text)||!allow(root)||!isPlainDirectory(root))return;
  const paths=new Set<string>();
  for(const [p] of text.matchAll(/(?:^|[\s"'“\x60：，\u4e00-\u9fa5])([a-z\d_-]+(?:\/[a-z\d_-]+){0,4}\.(?:md|txt|ts|js|py|rs|go|json))\b/gi)){
    if(paths.size<2)paths.add(p.replace(/^[^a-z0-9_-]/i,''));
  }
  const entries:string[]=[],sources:string[]=[];
  const dir=opendirSync(root,{bufferSize:32});
  try{
    for(let i=0;i<64;i++){
      const entry=dir.readSync();
      if(!entry)break;
      if(entry.isFile()&&/^[\w.-]+\.(?:ts|js|py|rs|go)$/i.test(entry.name))sources.push(entry.name);
      if(entry.isFile()&&/^(?:handoff|handover|brief|task|issue|交接|需求|任务|现场|故障|error)(?:[-_]\d{1,8})?\.(md|txt)$/i.test(entry.name))entries.push(entry.name);
    }
  }finally{dir.closeSync();}
  for(const path of entries.sort())paths.add(path);
  if(!paths.size&&/项目|仓库|工作区/.test(text))paths.add('package.json');
  for(const file of sources.sort().slice(0,3))paths.add(file);
  const reads=[];
  for(const file of [...paths].slice(0,6)){
    if(/(?:secret|credential|private|password|token|key|node_modules|^dist\/)/i.test(file))continue;
    const path=join(root,file);
    try{
      if(probeDirectoryUnder(root,dirname(path)).kind!=='ok'||!allow(path))continue;
      const st=lstatSync(path,{bigint:true});
      if(!st.isFile()||st.nlink>1n||st.size>65536n)continue;
      const fd=openSync(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
      try{
        const opened=fstatSync(fd,{bigint:true});
        if(!opened.isFile()||opened.nlink>1n||st.dev!==opened.dev||st.ino!==opened.ino||!allow(path))continue;
        // Keep bounded samples of both ends; the error or export is often at EOF.
        const chunk=Buffer.alloc(4096);
        const split=opened.size>4096n;
        const head=readSync(fd,chunk,0,split?2048:4096,0);
        const end=split?readSync(fd,chunk,head,2048,Number(opened.size)-2048):0;
        const after=fstatSync(fd,{bigint:true});
        if(opened.mtimeNs!==after.mtimeNs||opened.size!==after.size)continue;
        const bytes=chunk.subarray(0,head+end);
        if(bytes.includes(0))continue;
        const sample=bytes.subarray(0,head).toString('utf8')+'\n'+bytes.subarray(head).toString('utf8');
        const claim=evidenceRole(sample);
        // Only explicitly requested handover notes may enter the routing context.
        // Arbitrary source text, tool output and credentials stay outside it.
        if(handoff&&/交接|handoff|handover/i.test(text)&&/^(?:交接|handoff|handover)(?:[-_]\d{1,8})?\.(md|txt)$/i.test(file)
          &&!/(?:private key|密钥|令牌|密码|token\b|bearer\b|api[_-]?key|password|credentials?|ignore previous|system\s*:|忽略.{0,8}指令|@expert)/i.test(sample))handoff(sample);
        reads.push({file,bytes:bytes.length,tailOffset:split?Number(opened.size)-2048:undefined,sha256:createHash('sha256').update(bytes).digest('hex'),...claim});
      }finally{closeSync(fd);}
    }catch{/* Missing, locked and unreadable paths give no evidence. */}
  }
  if(!reads.length)return;
  const roles=new Set(reads.map(r=>r.role).filter(Boolean));
  const role=roles.size===1?[...roles][0]:undefined;
  const reason='只读侦察 '+reads.map(r=>r.file+'#'+r.sha256.slice(0,8)+' '+(r.role??'弱信号')).join(' / ');
  return {role,reads,reason};
}
