import { createInterface } from 'node:readline';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isAbsolute } from 'node:path';
const run = promisify(execFile);
const id = process.argv[2];
const text = { type: 'string', minLength: 1 };
const tool = (name, description, properties = {}) => ({ name, description, inputSchema: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false } });
const tools = id === 'ffmpeg' ? [tool('probe','查看本地媒体信息',{file:text}),tool('trim','裁剪为新的 MP4',{file:text,output:text,start:{type:'number',minimum:0},duration:{type:'number',exclusiveMinimum:0}})]
  : id === 'lark' ? [tool('auth_status','查看飞书登录状态'), tool('send_message','发送文本到指定会话',{chat_id:text,body:text})]
  : [tool('list_inbox','列出最近十封邮件'),tool('send_mail','发送纯文本邮件',{to:text,subject:text,body:text})];
async function command(binary, args) {
  try { const result = await run(binary,args,{timeout:10000,maxBuffer:65536,windowsHide:true}); return result.stdout.trim() || '已完成'; }
  catch { throw new Error('工具执行失败，请检查文件、依赖、登录状态和权限'); }
}
async function mailApi(url, payload) {
  const response = await fetch(url,{method:payload?'POST':'GET',headers:{Authorization:'Bearer '+process.env.ACCOUNT_TOKEN,'Content-Type':'application/json'},body:payload?JSON.stringify(payload):undefined,redirect:'error',signal:AbortSignal.timeout(9000)});
  if (!response.ok) throw new Error(`邮件服务 HTTP ${response.status}，请检查账户、令牌和授权范围`);
  return (await response.text()).slice(0,30000) || '服务已接受请求';
}
async function invoke(name,a) {
  const entry = tools.find(t=>t.name===name);
  if (!entry) throw new Error('未知工具');
  for (const [key,schema] of Object.entries(entry.inputSchema.properties)) {
    if (typeof a[key]!==schema.type || (schema.type==='string' && !a[key])) throw new Error('无效参数 '+key);
  }
  if (id==='ffmpeg') {
    if (!isAbsolute(a.file) || (name==='trim' && (!isAbsolute(a.output)||!a.output.toLowerCase().endsWith('.mp4')||!(a.duration>0)||!(a.start>=0)))) throw new Error('需要本机绝对路径和有效时间');
    return name==='probe' ? command(process.env.FFPROBE,['-protocol_whitelist','file','-v','error','-show_format','-show_streams','-of','json',a.file]) : command(process.env.FFMPEG,['-nostdin','-n','-protocol_whitelist','file','-ss',String(a.start),'-i',a.file,'-t',String(a.duration),'-f','mp4',a.output]);
  }
  if (id==='lark') {
    if (name==='auth_status') return command(process.env.LARK_BIN,['auth','status']);
    if (!/^oc_[\w-]+$/.test(a.chat_id)) throw new Error('chat_id 格式错误');
    return command(process.env.LARK_BIN,['im','+messages-send','--chat-id',a.chat_id,'--msg-type','text','--content='+JSON.stringify({text:a.body})]);
  }
  if (name==='send_mail' && (!/^[^\s@,;<>]+@[^\s@,;<>]+$/.test(a.to)||/[\r\n]/.test(a.subject))) throw new Error('收件人或主题无效');
  if (id==='outlook') {
    const base='https://graph.microsoft.com/v1.0/me/';
    return name==='list_inbox' ? mailApi(base+'mailFolders/inbox/messages?$top=10&$select=id,subject,from,receivedDateTime') : mailApi(base+'sendMail',{message:{subject:a.subject,body:{contentType:'Text',content:a.body},toRecipients:[{emailAddress:{address:a.to}}]}});
  }
  const base='https://gmail.googleapis.com/gmail/v1/users/me/messages';
  if (name==='list_inbox') return mailApi(base+'?labelIds=INBOX&maxResults=10');
  const mime=`To: ${a.to}\r\nSubject: =?UTF-8?B?${Buffer.from(a.subject).toString('base64')}?=\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from(a.body).toString('base64')}`;
  return mailApi(base+'/send',{raw:Buffer.from(mime).toString('base64url')});
}
for await (const line of createInterface({input:process.stdin})) {
  let msg;
  try {
    msg=JSON.parse(line);
    if (msg.id===undefined) continue;
    let result;
    if (msg.method==='initialize') result={protocolVersion:msg.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:id,version:'1'}};
    else if (msg.method==='tools/list') result={tools};
    else if (msg.method==='tools/call') result={content:[{type:'text',text:await invoke(msg.params.name,msg.params.arguments??{})}]};
    else throw new Error('未知 MCP 方法');
    console.log(JSON.stringify({jsonrpc:'2.0',id:msg.id,result}));
  } catch(e) { console.log(JSON.stringify({jsonrpc:'2.0',id:msg?.id??null,error:{code:-32000,message:e.message}})); }
}
