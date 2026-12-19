import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {webWatch,webBrief} from '../../src/chat/web-watch.ts';
test('local brief aggregates HTML RSS Atom and rejects redirects and non-HTTP sources',async t=>{
 const server=createServer((req,res)=>{
   if(req.url==='/redirect'){res.writeHead(302,{location:'/'});res.end();return;}
   res.end(req.url==='/rss'?'<rss><item><title>更新 A</title></item></rss>':req.url==='/atom'?'<entry><title>更新 B</title></entry>':'<script>更新 bad</script><p>更新 C</p><p>隐藏</p>');
 });
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(()=>{server.close();});
 const addr=server.address();assert(addr&&typeof addr!=='string');
 const url='http://127.0.0.1:'+addr.port;
 const result=await webBrief(webWatch([url,url+'/rss',url+'/atom'],['更新']),new AbortController().signal);
 assert.match(result,/更新 A/);assert.match(result,/更新 B/);assert.match(result,/更新 C/);assert.doesNotMatch(result,/bad|隐藏/);
 assert.throws(()=>webWatch(['file:///private']));assert.throws(()=>webWatch(['http://x:x@example.com']));
 await assert.rejects(webBrief(webWatch([url+'/redirect']),new AbortController().signal),/302/);
});

import {assistantExtension} from '../../src/chat/assistant.ts';
test('first watch call accepts the actual nested daily schedule and creates a draft only',async()=>{
 const ext=assistantExtension({scheduler:()=>null,settings:()=>({})} as never);
 const tool=ext.tools!({conversation:{origin:'assistant:app'}} as never).find(t=>t.name==='propose_watch')!;
 const result=await (tool.execute as Function)('first',{name:'每日更新',prompt:'简报',timeZone:'Asia/Shanghai',schedule:{daily:{time:'09:00'}},sources:['https://example.org/feed']});
 assert.match(result.content[0].text,/每天 09:00/);
 assert.match(result.content[0].text,/等待用户/);
});
