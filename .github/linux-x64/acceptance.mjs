// Run an unmodified public binary. The only simulated component is the model endpoint.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { existsSync, readFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright-core';

const kind=process.argv[2], browser=kind==='browser';
const exe={portable:resolve('VERNIER/vernier'),browser:resolve('VERNIER/workbench'),
  appimage:resolve('VERNIER-Linux-x64.AppImage'),installed:'/usr/bin/vernier-r18'}[kind];
assert.ok(exe && existsSync(exe));
const home=mkdtempSync(join(process.env.RUNNER_TEMP,'profile-'));
const project=join(home,'sample 中文 project'), destination=join(project,'output.txt');
mkdirSync(project);
const marker='qa-'+randomUUID(), expected='saved-'+randomUUID();
writeFileSync(join(project,'input.txt'),marker);
const modelId='fixture/local-stream';
const plans=['deny','write','read','shell'];
const requests=[];
let phase='hello',alreadyCalled=false;
const server=createServer(async(req,res)=>{
  if(req.method==='GET' && req.url==='/v1/models'){
    res.writeHead(200,{'content-type':'application/json'});
    return res.end(JSON.stringify({data:[{id:modelId,modalities:{input:["text","image"],output:["text"]},tool_call:true,context_window:64000,max_output_tokens:4096}]}));
  }
  if(req.method!=='POST' || req.url!=='/v1/chat/completions')return res.writeHead(404).end();
  let raw='';for await(const chunk of req)raw+=chunk;
  const body=JSON.parse(raw);
  const toolNames=(body.tools||[]).map(t=>t.function?.name);
  const msg=JSON.stringify(body.messages);
  const main=body.model===modelId && toolNames.length>0;
  const label=phase;
  const record={label,main,sameModel:body.model===modelId,tools:toolNames.length,
    read:msg.includes(marker),echo:msg.includes('SHELL_LINUX_17'),
    carried:msg.includes('ORIGINAL_ORANGE_18'),typed:msg.includes('LINUX_HELLO_18')};
  requests.push(record);
  if(requests.length>45)return res.writeHead(400).end();
  const base={id:'chatcmpl-'+randomUUID(),model:modelId,object:'chat.completion.chunk',created:Math.floor(Date.now()/1000)};
  const frame=(delta,finish_reason=null)=>'data: '+JSON.stringify({...base,choices:[{index:0,delta,finish_reason}]})+'\n\n';
  const fn=label==='shell'?'bash':label==='read'?'read':'write';
  const args=label==='shell'?{command:'printf SHELL_LINUX_17'}:label==='read'?{path:'input.txt'}:{path:'output.txt',content:expected};
  const run=plans.includes(label) && !alreadyCalled && toolNames.includes(fn);
  let data=frame({role:'assistant'});
  if(run){
    alreadyCalled=true;
    data+=frame({tool_calls:[{index:0,type:'function',id:'call_'+randomUUID().replaceAll('-',''),function:{name:fn,arguments:JSON.stringify(args)}}]});
  }else{
    data+=frame({content:'LINUX_RESULT_'});
    data+=frame({content:label.toUpperCase()});
  }
  data+=frame({},run?'tool_calls':'stop')+'data: '+JSON.stringify({...base,choices:[],usage:{prompt_tokens:123,completion_tokens:19,total_tokens:142}})+'\n\ndata: [DONE]\n\n';
  res.writeHead(200,{'content-type':'text/event-stream'});res.end(data);
});
server.listen(0,'127.0.0.1');await once(server,'listening');
const gateway='http://127.0.0.1:'+server.address().port;
const env={HOME:home,XDG_DATA_HOME:join(home,'.local/share'),XDG_CONFIG_HOME:join(home,'.config'),XDG_CACHE_HOME:join(home,'.cache'),
  HARNESS_MAGPIE_URL:gateway,PATH:process.env.PATH,LANG:'C.UTF-8',DISPLAY:process.env.DISPLAY,XAUTHORITY:process.env.XAUTHORITY};
if(kind==='appimage')env.APPIMAGE_EXTRACT_AND_RUN='1';
const sanitize=s=>String(s).replace(/https?:\/\/\S+/g,'[url]').replace(/[0-9a-f]{32,}/gi,'[redacted]').slice(0,335);
const issues=[],errors=[];
let child,exited,client,page,origin,logs='';
async function until(probe,label,ms=18000) {
  const end=Date.now()+ms;
  do {const r=await probe();if(r)return r;await wait(180);}while(Date.now()<end);
  throw Error('Timeout '+label);
}
async function boot(){
  logs='';
  child=spawn(exe,browser?[]:['--remote-debugging-port=19282',...(process.env.UI_COMPARE==='typescript'?['--vernier-typescript']:[])],{env});
  exited=once(child,'exit');
  for(const stream of [child.stdout,child.stderr]) stream.on('data',buf=>{logs+=buf});
  const addr=await until(async()=>{
    assert.equal(child.exitCode,null,'process stopped before UI');
    if(browser)return logs.match(/http:\/\/127\.0\.0\.1:\d+\S*/)?.[0];
    const targets=await fetch('http://127.0.0.1:19282/json/list').then(r=>r.json()).catch(()=>[]);
    return targets.find(x=>x.type==='page' && x.url.startsWith('http://127.0.0.1:'))?.url;
  },'startup',30000);
  origin=new URL(addr).origin;
  assert.equal((await fetch(origin+'/api/chat/bootstrap')).status,401);
  if(browser){
    client=await chromium.launch({executablePath:'/usr/bin/google-chrome',headless:true});
    page=await client.newPage();await page.goto(addr,{waitUntil:'domcontentloaded'});
  }else{
    client=await chromium.connectOverCDP('http://127.0.0.1:19282');
    page=client.contexts()[0].pages().find(p=>p.url().startsWith(origin));
  }
  page.on('pageerror',e=>errors.push(sanitize(e.message)));
  page.setDefaultTimeout(10000);
  await page.locator('#conn.open').waitFor({state:'attached'});
  const bootlog=browser?logs:readFileSync(join(home,'.local/share/vernier-r18/logs/backend.log'),'utf8');
  assert.equal(bootlog.includes('VERNIER rust-fast ABI 2 engine 1 workers'),process.env.UI_COMPARE!=='typescript');
  await page.waitForFunction(id=>window.H?.state?.models?.some(m=>m.id===id),modelId);
  console.log('PASS connected, anonymous 401, fixture in catalog',process.env.UI_COMPARE || 'Rust active');
}
async function close(){
  if(browser){
    await client.close();child.kill('SIGTERM');
  }else{
    const quit=spawn(exe,['--quit'],{env,stdio:'ignore'});
    assert.equal((await once(quit,'exit',{signal:AbortSignal.timeout(20000)}))[0],0);
  }
  assert.equal((await exited)[0],0);
  assert.equal(await fetch(origin,{signal:AbortSignal.timeout(1800)}).then(()=>true,()=>false),false);
  console.log('PASS graceful exit, no listener');
}
async function probe(name,action){
  try {await action();console.log('PASS',name);}
  catch(e){issues.push(name);console.log('FAIL',name,sanitize(e.message),sanitize(e.stack?.split('\n').find(l=>l.includes('acceptance.mjs'))||''));}
}
async function newChat(title) {
  return page.evaluate(async args=>{
    const c=await H.api.createConversation(args);
    H.state.convs.set(c.id,c);H.sidebar.schedule();
    await H.actions.open(c.id);
    return c.id;
  },{project,title,permission:'ask',modelId});
}
const snapshot=id=>page.evaluate(id=>H.api.conversation(id),id);
async function send(id,mode,text,decision,ui=false){
  phase=mode;alreadyCalled=false;
  const first=requests.length;
  const old=(await snapshot(id)).turns.length;
  if(ui){
    await page.locator('#input').fill(text);
    await page.locator('#btn-send').click();
  }else await page.evaluate(({id,text})=>H.api.send(id,{text}),{id,text});
  let approvals=0,last='';
  const t=await until(async()=>{
    const {turns}=await snapshot(id);
    if(turns.length<=old)return;
    const turn=turns.at(-1);
    const state=turn.status+' '+turn.blocks.map(b=>b.kind+(b.name?'/'+b.name:'')+(b.status?'/'+b.status:'')).join(',');
    if(last!==state){console.log(mode,state.slice(0,175));last=state;}
    for(const b of turn.blocks.filter(b=>b.kind==='approval' && b.decision==='pending')){
      assert.ok(decision && ++approvals<=3,'unexpected approval for '+b.toolName);
      assert.ok(['write','read','bash'].includes(b.toolName),'unexpected tool');
      if(mode==='write'||mode==='deny')assert.ok(!existsSync(destination),'write before approval');
      await page.evaluate(({approvalId,decision})=>H.api.approval(approvalId,decision),{approvalId:b.approvalId,decision});
    }
    if(turn.status!=='running')return turn;
  },'turn '+mode,27000);
  const seen=requests.slice(first);
  console.log('turn',mode,t.status,'approvals',approvals,'API requests',seen.length,'tool count',seen[0]?.tools);
  if(t.status!=='done')console.log('turn info',sanitize(t.blocks.find(b=>b.kind==='error')?.message||t.blocks.filter(b=>b.kind==='notice').at(-1)?.text||t.error));
  assert.equal(t.modelId,modelId);
  assert.ok(seen.some(r=>r.sameModel));
  if(mode!=='deny')assert.equal(t.status,'done');
  return {t,seen,approvals};
}
let firstId,secondId;
try{
  await boot();
  if (process.env.UI_COMPARE) {
    const capture=async view=>{
      await page.mouse.move(1,1);
      await page.evaluate(()=>document.fonts.ready.then(()=>null));
      await wait(900);
      await page.screenshot({path:join(process.env.RUNNER_TEMP,'parity',process.env.UI_COMPARE+'-'+view+'.png'),
        animations:'disabled',caret:'hide'});
    };
    await capture('start');
    await page.evaluate(path=>H.api.addProject({path}),project);
    await newChat('Linux QA handoff');
    await capture('session');
    await page.locator('#btn-font').first().click();
    await page.locator('.type-exact').waitFor();
    await capture('type');
    await page.keyboard.press('Escape');
    await close();
    assert.deepEqual(errors,[]);
    console.log('PASS captured', process.env.UI_COMPARE);
  } else {
  await page.evaluate(path=>H.api.addProject({path}),project);
  console.log('PASS register Unicode project with spaces');
  await probe('enter message through UI and receive streamed answer',async()=>{
    firstId=await newChat('Linux QA handoff');
    const {t,seen}=await send(firstId,'hello','LINUX_HELLO_18 ORIGINAL_ORANGE_18',null,true);
    assert.ok(seen.some(r=>r.typed));
    assert.ok(t.blocks.some(b=>b.kind==='text' && b.text.includes('LINUX_RESULT_HELLO')));
    await page.locator('#chat .turn-answer').filter({hasText:'LINUX_RESULT_HELLO'}).first().waitFor();
    assert.equal(await page.locator('#chat .turn-process:visible').count(),0);
  });
  await probe('handoff to independent ID with historical context',async()=>{
    const packet=await page.evaluate(id=>H.api.handoff(id),firstId);
    assert.ok(packet.brief.includes('ORIGINAL_ORANGE_18'));
    const next=await page.evaluate(async({id,packet,modelId})=>{
      const c=await H.api.continueInNew(id,{stamp:packet.stamp,brief:packet.brief,modelId});
      H.state.convs.set(c.id,c);await H.actions.open(c.id);return c;
    },{id:firstId,packet,modelId});
    secondId=next.id;
    assert.notEqual(firstId,secondId);assert.equal(next.permission,'ask');
    assert.equal((await snapshot(secondId)).turns.length,0);
    const {seen}=await send(secondId,'carry','Please continue from the handoff.');
    assert.ok(seen.some(r=>r.carried));
    const exported=await page.evaluate(id=>H.api.exportTranscript(id),firstId);
    assert.equal(exported.turns.length,1);
    assert.ok(exported.turns[0].assistant.includes('LINUX_RESULT_HELLO'));
  });
  for(const mode of plans)await probe('tool '+mode,async()=>{
    const id=await newChat('Linux '+mode);
    const prompt={deny:'Write a sample to output.txt. Wait for approval.',write:'Write one sample file output.txt.',read:'Read the text of input.txt.',shell:'Print the label using printf.'}[mode];
    const {t,seen,approvals}=await send(id,mode,prompt,mode==='deny'?'deny':'allow');
    assert.ok(alreadyCalled,'fixture tool not requested');
    if(mode==='deny'){
      assert.ok(approvals>0);assert.equal(existsSync(destination),false);
      assert.ok(t.blocks.some(b=>b.kind==='approval' && b.decision==='deny'));
    }else{
      if(mode==='write'){
        assert.equal(t.assessment?.verification,'verified');
        assert.ok(approvals>0);assert.equal(readFileSync(destination,'utf8').trim(),expected);
      }
      if(mode==='read')assert.ok(seen.some(r=>r.read),'reader did not receive on-disk nonce');
      if(mode==='shell')assert.ok(seen.some(r=>r.echo),'shell output absent');
      assert.ok(t.blocks.some(b=>b.kind==='tool' && b.status==='done'));
    }
  });
  await probe('manual local provider, explicit endpoint and model',async()=>{
    phase='manual';
    const id=await page.evaluate(async({project,gateway,modelId})=>{
      await H.api.saveProvider({id:'loopback',name:'QA manual',template:'custom',api:'openai-completions',
        baseUrl:gateway+'/v1',enabled:true,apiKey:'',headers:{},
        models:[{id:modelId,toolCall:true,contextWindow:64000,maxOutputTokens:4096}]});
      const convo=await H.api.createConversation({project,permission:'ask',title:'Manual',modelId:'custom:loopback/'+modelId});
      await H.api.send(convo.id,{text:'Manual service test'});
      return convo.id;
    },{project,gateway,modelId});
    const turn=await until(async()=>{
      const t=(await snapshot(id)).turns.at(-1);
      if(t && t.status!=='running')return t;
    },'manual provider');
    assert.equal(turn.modelId,'custom:loopback/'+modelId);
    assert.equal(turn.status,'done');
    assert.ok(turn.blocks.some(b=>b.kind==='text' && b.text.includes('LINUX_RESULT_MANUAL')));
  });
  await close();
  await boot();
  await probe('restart and existing conversation',async()=>{
    const saved=await snapshot(firstId);
    assert.equal(saved.turns.length,1);
    assert.ok(saved.turns[0].blocks.some(b=>b.kind==='text' && b.text.includes('LINUX_RESULT_HELLO')));
    assert.ok((await snapshot(secondId)).handoffContext.includes('ORIGINAL_ORANGE_18'));
    await page.evaluate(id=>H.actions.open(id),firstId);
    await page.locator('#chat').getByText('LINUX_RESULT_HELLO',{exact:true}).first().waitFor();
    assert.equal(readFileSync(destination,'utf8').trim(),expected);
  });
  const clicks=async s=>page.locator(s).first().click();
  const draft=async()=>page.locator('#input').inputValue();
  await probe('knowledge navigation, usage, timeline and artifact library',async()=>{
    await clicks('#btn-knowledge');await page.locator('#knowledge-view .vault-home').waitFor();
    await page.evaluate(()=>H.automation.showChat());
    await clicks('#btn-plugins');await clicks('[data-session-app=tokens]');
    assert.ok(await page.locator('.session-sheet progress').count());
    await clicks('[data-session-app=trajectory]');
    assert.equal(await page.locator('.session-line').count(),1);
    await clicks('[data-session-app=revisions]');
    await page.evaluate(()=>H.automation.showChat());
    await page.evaluate(()=>window.dispatchEvent(new CustomEvent('trutina-library',{detail:{mode:'library',conversationId:H.state.currentId}})));
    await page.locator('dialog.ip-library[open]').waitFor();
    await page.locator('dialog.ip-library header button').last().click();await page.locator('.ip-library').waitFor({state:'hidden'});
  });
  await probe('documented session menu and handoff preview',async()=>{
    await page.evaluate(id=>H.actions.open(id),firstId);
    const current=page.locator('.conv.active[data-id]').first();
    await current.hover();
    await current.locator('.conv-more').click();
    assert.ok(await page.getByRole('menuitem',{name:/复制会话 ID/}).isVisible());
    await page.getByRole('menuitem',{name:/在新会话中接续/}).click();
    const text=await page.locator('.handoff-text').inputValue();
    assert.ok(text.includes('ORIGINAL_ORANGE_18') && text.includes('接续位置'));
    await page.keyboard.press('Escape');
    await page.locator('dialog.modal[open]').waitFor({state:'hidden'});
  });
  await probe('theme picker and two annotations with undo',async()=>{
    await clicks('#btn-font');
    const sel=page.locator('.type-exact');await sel.waitFor();
    console.log('picker',await sel.evaluate(e=>[getComputedStyle(e).appearance,getComputedStyle(e,'::picker(select)').appearance]));
    assert.equal(await sel.evaluate(e=>getComputedStyle(e,'::picker(select)').appearance),'base-select');
    await sel.click();
    await page.keyboard.press('Escape');await page.keyboard.press('Escape');
    await page.evaluate(()=>H.composer.setText('保留既有草稿'));
    const item=page.locator('#chat .turn .user-text').last();
    await item.scrollIntoViewIfNeeded();
    await item.evaluate(el=>{const r=document.createRange();r.selectNodeContents(el);const s=getSelection();s.removeAllRanges();s.addRange(r);});
    await clicks('.quote-action');
    await page.locator('.note-field').fill('按此约束继续调整');
    await page.getByRole('button',{name:'加入草稿'}).click();
    assert.match(await draft(),/保留既有草稿\n【标注 1】[\s\S]*按此约束继续调整/);
    await page.evaluate(()=>{
      const canvas=document.createElement('canvas');canvas.width=720;canvas.height=440;
      const ctx=canvas.getContext('2d');ctx.fillStyle='#171e2e';ctx.fillRect(0,0,720,440);
      ctx.fillStyle='#27334a';ctx.fillRect(32,42,656,348);ctx.fillStyle='#fff';ctx.font='24px Microsoft YaHei';ctx.fillText('VERNIER   /   知识库',70,100);
      ctx.fillStyle='#a7bbdc';ctx.fillText('当前项目与全部文档',70,164);ctx.fillStyle='#0f1726';ctx.fillRect(70,215,490,55);
      ctx.fillStyle='#dedfeb';ctx.fillText('检索文档…',90,250);
      H.lightbox([{kind:'image',name:'标注示例.png',src:canvas.toDataURL()}]);
    });
    await clicks('.lightbox-annotate');
    const canvas=page.locator('.note-studio canvas');await canvas.waitFor();const b=await canvas.boundingBox();
    for(const dy of [.18,.43]){
      await page.mouse.move(b.x+50,b.y+dy*b.height);
      await page.mouse.down();await page.mouse.move(b.x+b.width*.70,b.y+(dy+.21)*b.height,{steps:8});await page.mouse.up();
      await page.locator('.region-list textarea').last().fill(dy===.18?'标题和说明之间缩小间距':'搜索框加宽并与右侧对齐');
    }
    assert.equal(await page.locator('.region-list textarea').count(),2);
    await page.getByRole('button',{name:'撤销上一处'}).click();
    assert.equal(await page.locator('.region-list textarea').count(),1);
    await page.getByRole('button',{name:'加入草稿'}).click();
    await page.locator('.note-studio').waitFor({state:'hidden'});
    assert.ok((await draft()).includes('【标注 2】')&&!(await draft()).includes('搜索框加宽'));
    assert.ok(await page.locator('.att-thumb,.att-bar-btn').count());
  });
  await close();
  console.log('page errors',errors.length,errors.slice(0,3));
  assert.deepEqual(errors,[]);
  assert.deepEqual(issues,[]);
  console.log('PASS all installed Linux cases',kind);
  }
}catch(e){
  console.log('fatal',sanitize(e.message),sanitize(e.stack?.split('\n').find(l=>l.includes('acceptance.mjs'))||''));
  console.log('last output',sanitize(logs.slice(-310)));
  process.exitCode=1;
}finally{
  if(child?.exitCode===null)child.kill('SIGTERM');
  server.closeAllConnections();server.close();
  if(client?.isConnected())await client.close().catch(()=>{});
}
