import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { appendFileSync, existsSync, readFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

async function serve(runtime, project, id, name) {
  globalThis.fetch = async () => { throw Error('Offline fixture'); };
  const { createChatEngine } = await import('../../src/chat/engine.ts');
  const { createEventBus, openChatStore, defaultSettings } = await import('../../src/chat/store.ts');
  const { startWorkbench } = await import('../../src/workbench/server.ts');
  const { fauxProvider, fauxAssistantMessage, fauxToolCall } = await import('../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js');
  const faux = fauxProvider({ provider: 'faux', api: 'faux', models: [{ id: 'faux-1', input: ['text'] }] });
  const info = { id: 'faux/faux-1', label: 'Synthetic', source: 'custom', providerId: 'faux', contextWindow: 128000, maxOutputTokens: 4096, toolCall: true };
  const models = { list: () => [info], pick: () => info, get: id => id === info.id ? info : null, listProviders: () => [], register: async registry => {
    registry.registerNativeProvider(faux.provider);
    return registry.getModel('faux', 'faux-1');
  } };
  const store = openChatStore(runtime);
  const bus = createEventBus({ runtime, origin: id => store.getConversation(id)?.origin });
  const settings = { get: defaultSettings };
  const {Type} = await import('../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs');
  const tools = ['ls','read','fixture_check'].map(name=>({name,label:name,description:'Inert fixture',parameters:Type.Object({path:Type.Optional(Type.String()),attempt:Type.Optional(Type.Number())}),
    async execute(callId) {
      appendFileSync(join(runtime,'calls.txt'),callId+'\n');
      return {content:[{type:'text',text:name==='fixture_check' ? `2026-12-03T10:01:0${callId.slice(-1)}Z fixture assertion: expected 12, got 13` : 'Synthetic directory entry'}],details:{}};
    }}));
  const engine = createChatEngine({store,bus,runtime,models,settings:settings.get,extensions:[{name:'fixture',tools:()=>tools}]});
  if (!id) id = engine.createConversation({project,modelId:info.id,permission:'full'}).id;
  const tool=(name,args,id)=>fauxAssistantMessage(fauxToolCall(name,args,{id}),{stopReason:'toolUse'});
  const responses={loop:[1,2,3].map(i=>tool('ls',{path:'.'},'ls-'+i)),progress:[1,2,3].map(i=>tool('fixture_check',{attempt:i},'check-'+i)),
    denial:[tool('read',{path:'.ssh/fixture'},'denied-read'),fauxAssistantMessage('Fixture reply.')],completion:Array.from({length:4},()=>fauxAssistantMessage('已完成。'))};
  faux.setResponses(responses[name].map((reply,i)=>()=>{appendFileSync(join(runtime,'requests.txt'),`${i+1}\n`);return reply;}));

  const server = await startWorkbench({ list: () => [] }, { port: 0, chat: { engine, bus, models, settings, skills: { list: () => [] } } });
  process.once('disconnect', async () => { await server.close(); await engine.close(); store.db.close(); });
  process.send({ url: server.url, id });
}

async function verify(name) {
  assert.ok(process.env.AGENT_BROWSER_CDP && process.env.AGENT_BROWSER_SESSION, 'Assigned desktop pane required');
  const dir = mkdtempSync(join(process.env.HARNESS_DATA_ROOT, 'm1-gui-'+name+'-'));
  console.log(dir);
  const project = join(dir, 'project');
  mkdirSync(project);
  const runtime = join(dir, 'runtime');
  const env = { ...process.env, HARNESS_DATA_ROOT: dir, HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, PI_CODING_AGENT_DIR: join(dir, 'pi'), AGENT_BROWSER_SOCKET_DIR: join(dir, 'browser') };
  mkdirSync(env.AGENT_BROWSER_SOCKET_DIR);
  const run = (cmd, args, output = 'pipe') => execFileSync(cmd, args, { cwd: dir, env, encoding: 'utf8', timeout: 45000, stdio: ['ignore', output, 'ignore'], maxBuffer: 16 << 20 });
  const browser = (...args) => {
    try {
      return run('agent-browser', ['--cdp', env.AGENT_BROWSER_CDP, ...args], args[0] === 'open' ? 'ignore' : 'pipe');
    } catch (error) {
      // The full command line contains the desktop endpoint and the workbench capability.
      throw Error(`agent-browser ${args[0]} failed (${error.code ?? error.status})`);
    }
  };
  let id = '', previous;
  for (const phase of ['initial', 'restart']) {
    const child = fork(fileURLToPath(import.meta.url), ['serve', runtime, project, id, name], { env, cwd: dir });
    const exit = once(child, 'exit');
    try {
      const [info] = await Promise.race([once(child, 'message'), exit.then(([code]) => { throw Error(`Fixture exited ${code}`); })]);
      id = info.id;
      browser('open', info.url);
      const selector = `.conv[data-id="${id}"]`;
      browser('wait', selector);
      browser('eval', `document.querySelector(${JSON.stringify(selector)}).click()`);

      if (phase==='initial') {
        browser('wait','--fn',`window.H?.current()?.id==='${id}'`);
        browser('eval',`(()=>{const input=document.querySelector('#input');input.value=${JSON.stringify(name==='completion'?'hello':`Synthetic ${name}`)};input.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('#btn-send').click()})()`);
      }
      browser('wait','.turn .turn-foot');
      const turn = JSON.parse(browser('eval',`(()=>{const t=document.querySelector('.turn');return {id:t.dataset.turnId,css:t.className,text:t.innerText}})()`));
      writeFileSync(join(dir,phase+'-turn.json'),JSON.stringify(turn,null,2));
      browser('wait', '--text', '事件回放');
      browser('eval', `document.querySelector(".session-replay > summary").click()`);
      browser('wait', '--fn', `document.querySelector('.session-replay[open] pre')?.textContent.trim().startsWith('[')`);
      const gui = JSON.parse(browser('get', 'text', '.session-replay[open] pre'));
      const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
      const rows = JSON.parse(run(process.execPath, [cli, '--runtime', runtime, 'replay', JSON.stringify({ session_id: id })]));
      writeFileSync(join(dir,phase+'-gui.json'),JSON.stringify(gui));
      writeFileSync(join(dir,phase+'-cli.json'),JSON.stringify(rows));
      const disk=readFileSync(join(runtime,'chat-events.jsonl'),'utf8').trim().split('\n').map(JSON.parse).filter(r=>r.session_id===id && r.visibility==='session');
      assert.deepEqual(gui,rows); assert.deepEqual(gui,disk);
      const specs={loop:['ToolLoop','pause','aborted','暂停',3,['ls-1','ls-2']],progress:['NoProgress','pause','aborted','暂停',2,['check-1','check-2']],denial:['destructive-operation-gate','deny','done','已拒绝',2,[]],completion:['Stop','block','incomplete','未验证',2,[]]};
      const [hook,outcome,status,label,n,calls]=specs[name];
      const events=rows.filter(r=>r.payload.turnId===turn.id);
      const hits=events.filter(r=>r.type==='hook_fired' && r.agent_id==='main' && r.payload.hook===hook && r.payload.outcome===outcome);
      assert.equal(hits.length,name==='completion'?2:1,`${name} hook count`);
      assert.equal(events.filter(r=>r.type==='turn').at(-1)?.payload.status,status);
      assert.ok(turn.css.split(' ').includes('st-'+status),turn.css);
      assert.ok(turn.text.includes(label),`${name} GUI missing ${label}`);
      const log=file=>existsSync(join(runtime,file))?readFileSync(join(runtime,file),'utf8').trim().split('\n'):[];
      assert.deepEqual(log('calls.txt'),calls); assert.equal(log('requests.txt').length,n);
      if (name==='denial') {
        assert.equal(hits[0].payload.toolCallId,'denied-read');
        assert.ok(events.some(r=>r.type==='block' && r.payload.blockId==='tool:denied-read' && r.payload.status==='denied'));
      }
      if (name==='completion') {
        const db=new DatabaseSync(join(runtime,'chat','chat.sqlite'),{readOnly:true});
        try { for(const h of hits) assert.equal(db.prepare('SELECT command FROM hook_runs WHERE id=? AND turnId=?').get(h.payload.runId,turn.id)?.command,'builtin:completion-gate'); } finally {db.close();}
      }
      if(previous) assert.deepEqual(rows,previous);
      previous=rows;
      console.log(`${name} ${phase}: ${status}, ${hits.length} ${hook}, turn ${turn.id}`);
    } finally {
      if (child.connected) child.disconnect();
      await exit;
    }
  }
}
if (process.argv[2] === 'serve') await serve(...process.argv.slice(3));
else for (const name of ['loop','progress','denial','completion']) { try {await verify(name);} catch(e) { console.error(name,String(e.message).slice(0,350)); process.exitCode=1; } }
