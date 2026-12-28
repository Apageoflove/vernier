import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';
import fs from 'node:fs';
import path from 'node:path';

const [exe,label] = process.argv.slice(2);
const env = {...process.env, HOME:fs.mkdtempSync(path.join(process.env.RUNNER_TEMP,'user-'))};
env.XDG_CONFIG_HOME=path.join(env.HOME,'.config');
env.XDG_DATA_HOME=path.join(env.HOME,'.local/share');
if(label==='appimage') env.APPIMAGE_EXTRACT_AND_RUN='1';
const web=label==='browser';
const child=spawn(exe,web ? [] : ['--remote-debugging-port=19282'],{env});
let logs='';
for(const s of [child.stdout,child.stderr]) s.on('data', chunk=>{logs+=chunk});
const stopped=once(child,'exit');
let url, socket;
try {
  for (let i=0;i<90 && child.exitCode===null;i++) {
    await wait(220);
    if (web) {
      url=logs.match(/http:\/\/127\.0\.0\.1:\d+[^\s]*/)?.[0];
      if(url) break;
    } else {
      const list=await fetch('http://127.0.0.1:19282/json/list').then(r=>r.json()).catch(()=>[]);
      const page=list.find(p=>p.type==='page' && p.url.startsWith('http://127.0.0.1:'));
      if (page) {
        url=page.url;
        socket=new WebSocket(page.webSocketDebuggerUrl);
        await once(socket,'open');
        break;
      }
    }
    if (i%25===10) console.log(label,'waiting for local service');
  }
  assert(url,'no local workbench URL');
  const origin=new URL(url).origin;
  const response=await fetch(url,{signal:AbortSignal.timeout(4000)});
  assert.equal(response.status,200);
  assert.match(await response.text(),/<html/i);
  console.log(label,'localhost HTTP 200');
  const profile=path.join(env.HOME,'.local/share/vernier-r18');
  const boot=web ? logs : fs.readFileSync(path.join(profile,'logs/backend.log'),'utf8');
  assert.match(boot,/VERNIER rust-fast ABI 2 engine 1 workers [1-4]/);
  console.log(label,'Rust ABI 2 and local engine ready');
  if(web) child.kill('SIGTERM');
  else {
    let ok=false;
    for (let i=1;i<=35;i++) {
      socket.send(JSON.stringify({id:i,method:'Runtime.evaluate',params:{expression:'document.body.innerText',returnByValue:true}}));
      const [event]=await once(socket,'message',{signal:AbortSignal.timeout(3000)});
      const text=JSON.parse(event.data).result.result.value;
      if(text.includes('选择项目文件夹') && /新对话|New Thread/.test(text)) {ok=true;break}
      await wait(240);
    }
    assert(ok,'workspace did not render');
    console.log(label,'rendered project picker and new conversation');
    socket.close();
    const quit=spawn(exe,['--quit'],{env,stdio:'ignore'});
    assert.equal((await once(quit,'exit',{signal:AbortSignal.timeout(15000)}))[0],0);
  }
  assert.equal((await stopped)[0],0);
  assert.equal(await fetch(origin,{signal:AbortSignal.timeout(1500)}).then(()=>true,()=>false),false);
  console.log(label,'clean exit and closed backend');
} catch (e) {
  console.error(logs.replace(/https?:\/\/\S+/g,'[url]').slice(-1400));
  throw e;
} finally {
  socket?.close();
  if (child.exitCode===null) child.kill('SIGTERM');
}
