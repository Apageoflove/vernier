/** Opt-in loopback acceptance. Uses only the designated product model and disposable F-drive data. */
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createChatStack} from '../../src/chat/index.ts';
import {startWorkbench} from '../../src/workbench/server.ts';
const modelId='auto/deepseek-v4.1-flash';
assert.ok(process.env.HARNESS_DATA_ROOT,'source the development environment first');
const tmp=join(process.env.HARNESS_DATA_ROOT,'tmp');await mkdir(tmp,{recursive:true});
const root=await mkdtemp(join(tmp,'painpoints-k-live-')),project=join(root,'project');await mkdir(project);
const chat=await createChatStack(join(root,'runtime'));let server;
try {
  server=await startWorkbench({}, {port:17540,chat});const url=new URL(server.url);assert.equal(url.port,'17540');
  async function api(path,body) {
    const res=await fetch(url.origin+'/api/chat/'+path,{method:body===undefined?'GET':'POST',headers:{Authorization:'Bearer '+url.hash.slice(5),Origin:url.origin,'Content-Type':'application/json'},body:JSON.stringify(body)});
    const reply=await res.json();if(!res.ok) throw Error(`${res.status} ${reply.error}`);return reply;
  }
  if(process.env.AGENT_BROWSER_CDP && process.env.K_BROWSER) {
    const pkg=join(project,'broken-mcp'),dir=join(pkg,'.codex-plugin'),fixture=join(pkg,'broken.mjs');
    await mkdir(dir,{recursive:true});await writeFile(fixture,"console.error('K2-DIAGNOSTIC-MARKER');setInterval(()=>{},1000);");
    await writeFile(join(dir,'plugin.json'),JSON.stringify({name:'k2-diagnostic',mcpServers:{fixture:{command:process.execPath,args:[fixture]}}}));
    console.log('Starting K2 diagnostics');
    const review=await api('plugins/inspect',{path:pkg});await api('plugins/import',{path:pkg,hash:review.hash,trust:true});
    const browser=async(...args)=>{console.log('Browser step',args[0]);try{return await promisify(execFile)(process.env.K_BROWSER,['--cdp',process.env.AGENT_BROWSER_CDP,...args],{timeout:25000});}catch{throw Error('Browser acceptance failed at '+args[0]);}};
    await browser('open','about:blank');await browser('open',url.href);await browser('wait','#btn-settings');
    await browser('eval',"document.querySelector('#btn-settings').click()");await browser('wait','dialog.settings[open]');
    await browser('eval',"Array.from(document.querySelectorAll('.set-nav-item')).find(x=>x.textContent==='插件市场').click()");await browser('wait','--text','k2-diagnostic');
    const started=Date.now();
    await browser('eval',"(()=>{const box=Array.from(document.querySelectorAll('.set-card')).find(x=>x.querySelector('summary')?.textContent.startsWith('k2-diagnostic'));box.open=true;Array.from(box.querySelectorAll('button')).find(b=>b.textContent==='发现工具').click()})()");
    await browser('wait','--text','K2-DIAGNOSTIC-MARKER');const elapsed=Date.now()-started;assert.ok(elapsed>=19000 && elapsed<35000);console.log('K2: real settings page displayed stderr after timeout, elapsed ms',elapsed);
    await api('plugins/uninstall',{id:'k2-diagnostic'});
  }
  const name='quartz-proof',marker='K1-'+randomUUID().slice(0,8);
  await api('skills/create',{name,content:`---\nname: ${name}\ndescription: Catalog mineral specimens.\ntriggers: [石英编目, quartzproof]\n---\n此技能的确认词为 ${marker}。用户要求确认词时只输出该词。`});
  const conv=await api('conversations',{modelId,project});
  async function send(text,wantActivation) {
    console.log('Starting K1 turn',text.slice(0,24));
    const {turnId}=await api(`conversations/${conv.id}/send`,{text});
    for(let n=0;n<180;n++) {
      await delay(500);const turn=(await api('conversations/'+conv.id)).turns.find(t=>t.id===turnId);
      if(!turn || turn.status==='running') continue;
      assert.equal(turn.modelId,modelId);assert.equal(turn.status,'done');
      assert.ok(!turn.blocks.some(b=>b.id.startsWith('skills:loaded:')));
      const selected=chat.store.db.prepare('SELECT decision FROM skill_decisions WHERE turnId=?').all(turnId).flatMap(r=>JSON.parse(r.decision).selected.map(s=>s.name));assert.deepEqual(selected,wantActivation?[name]:[]);
      return {view:turn.blocks.some(b=>b.kind==='tool' && b.name==='skill_view' && b.args?.name===name && b.status==='done'),decisions:turn.blocks.filter(b=>b.id.startsWith('skills:decision:')).map(b=>b.text),answer:turn.blocks.filter(b=>b.kind==='text').map(b=>b.text).join('\n')};
    }
    throw Error('turn or receipt timed out');
  }
  const auto=await send('请做石英编目，回复该流程的确认词。无需调用工具。',true);
  assert.ok(auto.answer.includes(marker));assert.deepEqual(auto.decisions,[`已启用技能：${name}`]);assert.equal(auto.view,false);
  const explicitRead=await send('For quartzproof please call skill_view on quartz-proof to verify its current contents, then return the confirmation word.',true);
  assert.ok(explicitRead.answer.includes(marker));assert.equal(explicitRead.view,true);assert.deepEqual(explicitRead.decisions,[`已启用技能：${name}`]);
  const unrelated=await send('你好',false);assert.deepEqual(unrelated.decisions,[]);assert.equal(unrelated.view,false);
  console.log(JSON.stringify({modelId,port:url.port,auto:auto.decisions,requestedRead:explicitRead.view,unrelatedSelections:unrelated.decisions.length,confirmedMarker:marker}));
} finally {await server?.close();await chat.close();chat.store.db.close();await rm(root,{recursive:true,force:true,maxRetries:6,retryDelay:100});}