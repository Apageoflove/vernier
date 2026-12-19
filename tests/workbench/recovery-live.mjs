// Opt-in Chromium recovery regression with two local synthetic providers.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startWorkbench } from '../../src/workbench/server.ts';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import { usageLedger } from '../../src/chat/usage.ts';
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';

const root = mkdtempSync(join(process.env.HARNESS_DATA_ROOT, 'r27-'));
const dir = join(root, 'runtime');
const project = join(root, 'project');
mkdirSync(project);
const settings = defaultSettings();
const fixtures = ['primary', 'backup'].map(provider => ({
  faux: fauxProvider({ provider, api: 'faux', models: [{ id: 'm' }] }),
  info: { id: provider + '/m', label: provider, providerId: provider, source: 'custom', toolCall: true, contextWindow: 128000, pricing: {prompt: 0.000001, completion: 0.000002} }
}));
const [primary, backup] = fixtures;
const models = { list: () => fixtures.map(f => f.info), get: id => fixtures.find(f => f.info.id === id)?.info,
  pick: id => models.get(id) ?? primary.info, register: async (runtime, id) => {
    const f = fixtures.find(f => f.info.id === id);
    runtime.registerNativeProvider(f.faux.provider);
    return runtime.getModel(f.info.providerId, 'm');
  } };
const store = openChatStore(dir), bus = createEventBus();
const engine = createChatEngine({runtime: dir, store, bus, models, settings: () => settings, piRetryBaseMs: 5, retryMaxWaitMs: 1});
const conv = engine.createConversation({ project, modelId: primary.info.id, permission: 'full' });
const board = await startWorkbench({}, { port: 0, chat: { engine, store, bus, models, settings: {get: () => settings}, skills: {list: async () => []} } });
const embedded = process.env.FACTORY_DESKTOP_CDP_PORT && process.env.AGENT_BROWSER_CDP;
const args = embedded ? ['--cdp', embedded] : ['--profile', join(dir, 'profile')];
const env = {...process.env, AGENT_BROWSER_SESSION: process.env.AGENT_BROWSER_SESSION || 'r27-'+process.pid};
async function browser(...cmd) {
  try { return (await promisify(execFile)('agent-browser', [...args,...cmd], {env, timeout: 35000})).stdout.trim(); }
  catch (error) { throw Error(cmd[0]+' '+String(error.stderr || error.code).replaceAll(board.url,'[workbench]')); }
}
const js = code => browser('eval','-b',Buffer.from(code).toString('base64'));
const wait = code => browser('wait','--fn',code);
const click = selector => js(`Array.from(document.querySelectorAll(${JSON.stringify(selector)})).at(-1).click()`);
const clickLabel = label => js(`Array.from(document.querySelectorAll("button")).findLast(b=>b.textContent.trim()===${JSON.stringify(label)}).click()`);
const latest = () => store.listTurns(conv.id).at(-1);
const send = async text => {await js(`{const el=document.querySelector("#input");el.value=${JSON.stringify(text)};el.dispatchEvent(new Event("input",{bubbles:true}));true}`); await js(`document.querySelector("#btn-send").click()`);};
const failed = text => fauxAssistantMessage('', {stopReason:'error',errorMessage:text});
function success(text, command) {
  return context => {
    const users = context.messages.filter(m => m.role === 'user' && !(typeof m.content === 'string' && m.content.startsWith('<requirements>'))).map(m=>JSON.stringify(m.content));
    assert.equal(users.filter(s=>s.includes(command)).length,1);
    assert.match(users.at(-1),/从中断处继续/);
    return fauxAssistantMessage(text, {responseId:text});
  };
}
let expectedTurns, expectedSteps;
const entries = db => usageLedger(db).steps(conv.id);
try {
  await browser('open',board.url);
  await wait(`window.H?.state.convs.has('${conv.id}')`);
  await js(`H.actions.open('${conv.id}').then(()=>true)`);
  const windows = process.platform === 'win32';
  const command = windows ? ". F:\\harness\\tools\\env.ps1; Add-Content -LiteralPath marker.txt -Value once -Encoding ASCII" : "echo once >> marker.txt";
  const tool = fauxToolCall(windows ? 'powershell' : 'bash', {command});
  primary.faux.setResponses([fauxAssistantMessage(tool, {stopReason:'toolUse'}),
    ...Array.from({length:3},()=>failed('429 Too Many Requests, retry-after: 1'))]);
  const original = 'R27 original command';
  await send(original);
  await browser('wait','.foot-continue');
  const marker = () => readFileSync(join(project,'marker.txt'),'utf8').trim();
  assert.equal(marker(),'once');
  const first = latest().id;
  const before = entries(store.db);
  primary.faux.setResponses([success('r27-resumed',original)]);
  await click('.foot-continue');
  await browser('wait','--text','r27-resumed');
  assert.equal(latest().id,first);
  assert.equal(latest().messages.length,1);
  const after = entries(store.db);
  assert.equal(after.length,before.length+1);
  assert.deepEqual(after.slice(0,before.length),before);
  assert.ok(after.at(-1).cost > 0);
  const secondCommand = 'R27 missing model';
  primary.faux.setResponses([failed('404 model not found')]);
  await send(secondCommand);
  await browser('wait','.foot-continue');
  const second = latest().id;
  const prior = entries(store.db);
  backup.faux.setResponses([success('r27-backup',secondCommand)]);
  await clickLabel('使用备用模型');
  await browser('select','dialog select[aria-label="备用模型"]',backup.info.id);
  await clickLabel('继续本轮');
  await browser('wait','--text','r27-backup');
  assert.equal(latest().id,second);
  assert.equal(latest().modelId,backup.info.id);
  assert.equal(latest().messages.length,1);
  await wait(`Array.from(document.querySelectorAll('.turn-foot .mono')).some(e=>e.textContent==='backup/m')`);
  const backed = entries(store.db);
  assert.deepEqual(backed.slice(0,prior.length),prior);
  assert.equal(backed.length,prior.length+1);
  assert.equal(backed.at(-1).modelId,backup.info.id);
  assert.ok(backed.at(-1).cost > 0);
  primary.faux.setResponses([fauxAssistantMessage('r27-regenerated'),failed('429 Too Many Requests'),fauxAssistantMessage('r27-new-turn')]);
  await click('button[aria-label="重新生成"]');
  await clickLabel('重新生成');
  await browser('wait','--text','r27-regenerated');
  const regenerated = latest().id;
  assert.notEqual(regenerated,second);
  assert.equal(latest().userText,secondCommand);
  assert.equal(latest().modelId,primary.info.id);
  await send('R27 new command');
  await browser('wait','--text','r27-new-turn');
  expectedTurns = store.listTurns(conv.id,true);
  assert.equal(expectedTurns.length,4);
  assert.equal(expectedTurns.find(t=>t.id===second).hidden,true);
  assert.equal(latest().parentTurnId,regenerated);
  assert.equal(latest().status,'done');
  assert.equal(latest().messages.length,1);
  assert.equal(marker(),'once');
  expectedSteps = entries(store.db);
} finally {
  if (!embedded) await browser('close').catch(()=>{});
  await board.close(); await engine.close(); store.db.close();
}
const reopened = openChatStore(dir);
try {
  assert.deepEqual(reopened.listTurns(conv.id,true),expectedTurns);
  assert.deepEqual(entries(reopened.db),expectedSteps);
  console.log(JSON.stringify({dir,turns:expectedTurns.map(t=>({id:t.id,model:t.modelId,hidden:!!t.hidden})),steps:expectedSteps.map(s=>({model:s.modelId,cost:s.cost}))}));
} finally {reopened.db.close();}