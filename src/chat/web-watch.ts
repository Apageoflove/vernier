import { isIPv4 } from 'node:net';
import { lookup } from 'node:dns/promises';
import { get as http } from 'node:http';
import { get as https } from 'node:https';

export type WebWatch={sources:string[];keywords:string[]};
export function webWatch(sources:unknown,keywords:unknown=[]):WebWatch {
  if(!Array.isArray(sources)||!sources.length||sources.length>10)throw Error('请输入 1–10 条网页、RSS 或 Atom 地址');
  if(!Array.isArray(keywords)||keywords.length>30||keywords.some(k=>typeof k!=='string'||!k.trim()||k.length>100))throw Error('关键词格式不正确');
  const urls=sources.map(value=>{
    if(typeof value!=='string'||value.length>2048)throw Error('来源地址无效');
    const url=new URL(value);
    if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.hostname.includes(':'))throw Error('仅支持不含身份凭据的 HTTP(S) 地址');
    if(url.hostname!=='127.0.0.1'&&url.port)throw Error('公网来源请用标准端口');
    url.hash='';
    return url.href;
  });
  return {sources:[...new Set(urls)],keywords:keywords.map(k=>k.trim())};
}

// TUN fake IPs cannot be connected to directly. A host may opt in exact, public
// HTTPS source names for encrypted re-resolution. Never pass paths or query strings.
export async function watchAddress(url:URL,address:string,signal:AbortSignal,
    allowed=process.env.HARNESS_WATCH_PUBLIC_DNS_HOSTS??'',request=fetch) {
  if(!/^198\.(18|19)\./.test(address)||url.protocol!=='https:'||isIPv4(url.hostname)||
      !allowed.split(',').map(s=>s.trim().toLowerCase()).includes(url.hostname))return address;
  const response=await request('https://dns.alidns.com/resolve?name='+encodeURIComponent(url.hostname)+'&type=A',
    {signal,redirect:'error',credentials:'omit'});
  if(!response.ok)throw Error('公网解析失败');
  const result=await response.json() as {Status?:number;Answer?:{type:number;data:string}[]};
  const ip=result.Answer?.find(a=>a.type===1)?.data;
  if(result.Status!==0||!ip||!isIPv4(ip))throw Error('公网解析无有效地址');
  return ip;
}
export function publicAddress(address:string){
  if(!isIPv4(address))return false;
  const [a,b,c]=address.split('.').map(Number);
  return !(a===0||a===10||a===127||a!>=224||a===169&&b===254||a===172&&b!>=16&&b!<=31||
    a===192&&[0,168].includes(b!)||a===100&&b!>=64&&b!<=127||a===198&&[18,19].includes(b!)||
    a===198&&b===51&&c===100||a===203&&b===0&&c===113);
}
// Resolve once and connect to that address. Only an explicitly confirmed literal loopback URL may be local.
async function download(url:URL,signal:AbortSignal){
  const local=url.hostname==='127.0.0.1';
  if(!local&&[process.env.HARNESS_TRUTINA_OFFLINE,process.env.TRUTINA_OFFLINE].some(v=>v!==undefined&&v!=='0'))throw Error('离线状态仅允许本机回环');
  const initial=await lookup(url.hostname,{family:4});
  const address=await watchAddress(url,initial.address,signal);
  if(!local&&!publicAddress(address))throw Error('不支持内网或保留地址');
  signal.throwIfAborted();
  return new Promise<string>((resolve,reject)=>{
    const send=url.protocol==='https:'?https:http;
    const req=send(url,{signal,agent:false,family:4,lookup:(_host,_opts,done)=>done(null,address,4),
      headers:{Accept:'text/html, application/rss+xml, application/atom+xml, application/xml, text/plain','User-Agent':'Trutina-local-watch/1'}},res=>{
      res.on('error',reject);
      if(res.statusCode!==200){res.destroy();reject(Error('HTTP '+res.statusCode+'，请填写最终公开地址'));return;}
      const chunks:Buffer[]=[];let length=0;
      res.on('data',(chunk:Buffer)=>{
        length+=chunk.length;
        if(length>2*1024*1024){res.destroy(Error('来源超过 2 MiB'));return;}
        chunks.push(chunk);
      });
      res.on('end',()=>resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('error',reject);
  });
}
export function digestItems(raw:string,keywords:string[]){
  const clean=(s:string)=>s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,'$1').replace(/<[^>]{1,2048}>/g,' ')
    .replace(/&(?:nbsp|amp|lt|gt|quot|apos);/gi,m=>({'&amp;':'&','&lt;':'<','&gt;':'>','&quot;':'"','&apos;':"'"})[m]??' ')
    .replace(/\s+/g,' ').trim();
  const feed=raw.split(/<(?:item|entry)\b[^>]*>/i).slice(1);
  const entries=feed.length?feed.map(item=>clean(item.split(/<\/(?:item|entry)>/i,1)[0]!)):
    raw.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi,' ').split(/<\/(?:p|div|li|article|h[1-6]|title)>/i).map(clean);
  return [...new Set(entries.filter(t=>t&&(!keywords.length||keywords.some(k=>t.toLowerCase().includes(k.toLowerCase())))))];
}
export async function webBrief(watch:WebWatch,signal:AbortSignal){
  const spec=webWatch(watch.sources,watch.keywords);
  const results=await Promise.all(spec.sources.map(async source=>{
    try{
      const raw=await download(new URL(source),AbortSignal.any([signal,AbortSignal.timeout(15000)]));
      const items=digestItems(raw,spec.keywords);
      // Plain text is also safe when opened in the conversation Markdown renderer.
      const text=items.slice(0,30).map(t=>'• '+t.slice(0,480)).join('\n')||'没有匹配的内容';
      return {ok:true,text:source+' · '+items.length+' 条\n'+text};
    }catch(e){return {ok:false,text:source+' · 抓取失败 '+(e as Error).message};}
  }));
  signal.throwIfAborted();
  if(!results.some(r=>r.ok))throw Error(results.map(r=>r.text).join('\n'));
  return '本地简报 · '+new Date().toISOString()+'\n\n'+results.map(r=>r.text.replace(/[<>\[\]`*_\\]/g,' ')).join('\n\n');
}
