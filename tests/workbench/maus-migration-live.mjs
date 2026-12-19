// Run after sourcing tools/env.ps1. The real workbench and bot HTTP route use an isolated settings store.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdir, mkdtemp, readFile, writeFile, rm, rmdir} from 'node:fs/promises';
import {join} from 'node:path';
import {startWorkbench} from '../../src/workbench/server.ts';
import {DatabaseSync} from 'node:sqlite';
import {createCronScheduler} from '../../src/chat/cron.ts';
import {loadSettings} from '../../src/chat/store.ts';

const root = await mkdtemp(join(process.env.HARNESS_DATA_ROOT, 'maus-fixture-'));
const registry = [
  {id:'b3b55067-2ca2-4c72-9ab3-92c243341dee', name:'Beta', soul:'Persona alpha', tasks:[], title:'ignored-marker'},
  {id:'843b1dc6-e744-4880-b441-0ff76cd145f5', name:'Beta', soul:'Persona beta', tasks:[], modelSelection:{model:'ignored-marker'}},
  {id:'903ad777-6e2a-4127-9e6e-b79707616684', name:'Gamma'}
];
const routines = {routines:[{id:'728efd31-cffe-495f-9df7-de83024b449c', botId:registry[1].id, target:'bot', runOn:'maus', durationMinutes:30, enabled:true, name:'Original schedule', prompt:'Inspect local fixture', schedule:{type:'once',at:1893456000000},attachments:[]}],runs:[]};
const settings = loadSettings(root);
let writes = 0;
settings.update({bot:{name:'Existing bot',persona:'Existing persona'}});
const before = settings.get();
const settingsFile = join(root,'chat','settings.json');
const settingsBytes = await readFile(settingsFile);
const db = new DatabaseSync(join(root,'cron.db'));
const cron = createCronScheduler({engine:{},store:{db},bus:{emit(){}},settings:settings.get});
const board = await startWorkbench({}, {port:0, chat:{cron, settings:{get:settings.get,update:patch=>{writes++;return settings.update(patch);}}, engine:{listConversations:()=>[]}, models:{list:()=>[]}, skills:{list:async()=>[]}, bus:{since:()=>[],subscribe:()=>()=>{}}}});
const embedded = process.env.FACTORY_DESKTOP_CDP_PORT && process.env.AGENT_BROWSER_CDP;
const env = {...process.env};
if (!env.AGENT_BROWSER_SESSION) env.AGENT_BROWSER_SESSION = 'maus-test-'+process.pid;
if (!embedded) env.AGENT_BROWSER_SOCKET_DIR = join(root,'browser');
const args = embedded ? ['--cdp',process.env.AGENT_BROWSER_CDP] : ['--profile',join(root,'profile')];
async function browser(...command) {
  try {return (await promisify(execFile)('agent-browser',[...args,...command],{env,timeout:22000,windowsHide:true})).stdout.trim();}
  catch(e){throw Error('Browser step '+command[0]+' failed: '+String(e.stderr||e.code).replaceAll(board.url,'[workbench]'));}
}
async function js(source){return browser('eval','-b',Buffer.from(source).toString('base64'));}
async function clickLabel(label) { await js(`Array.from(document.querySelectorAll("button")).find(b=>b.textContent.trim()===${JSON.stringify(label)}).click()`); }
try {
  const botsPath=join(root,'bots.json'), routinePath=join(root,'routines.json');
  await writeFile(botsPath,JSON.stringify(registry)); await writeFile(routinePath,JSON.stringify(routines));
  const invalidDir = join(root,'invalid');
  await mkdir(invalidDir);
  const invalidPath = join(invalidDir,'bots.json');
  await writeFile(invalidPath,'{invalid');
  const sources = await Promise.all([botsPath,routinePath,invalidPath].map(async path=>[path,await readFile(path)]));
  async function checkSources() {
    for (const [path,bytes] of sources) assert.deepEqual(await readFile(path),bytes,path);
  }
  await browser('open',board.url);
  await browser('wait','--fn','Boolean(window.H?.settings)');
  await js('document.getElementById("btn-settings").click()');
  await clickLabel('机器人');
  await browser('wait','--fn','Boolean(document.querySelector("dialog input[type=file]"))');
  await browser('upload','dialog input[type=file]',invalidPath);
  await browser('wait','--text','请检查 JSON 格式');
  assert.equal(writes,0);
  await browser('upload','dialog input[type=file]',botsPath,routinePath);
  const selector='dialog select[aria-label]';
  await browser('wait','--fn',`document.querySelector('${selector}')?.options.length===3`);
  await browser('select',selector,'1');
  assert.match(await js('document.querySelector(".set-content").textContent'),/Persona beta.*Original schedule/s);
  assert.equal(await js('document.querySelector(".set-content").textContent.includes("ignored-marker")'),'false');
  assert.equal(writes,0); assert.equal(cron.list().length,0);
  await clickLabel('确认导入此停用草稿');
  await browser('wait','--text','已关联定时任务');
  const [job]=cron.list(); assert.equal(job.maus.roleId,registry[1].id); assert.equal(job.enabled,false); assert.equal(job.deliver,'conversation'); assert.equal(job.timeoutMinutes,180);
  assert.equal(writes,0);
  // Occupy the staging filename to fail the real writer before rename.
  await mkdir(settingsFile+'.tmp');
  await js(`
    window.profileRequests = [];
    const send = window.fetch;
    window.fetch = async (url, opts) => {
      const response = await send(url, opts);
      if (url === '/api/chat/bot' && opts?.method === 'POST') {
        profileRequests.push(JSON.parse(opts.body));
        if (!response.ok) window.profileError = (await response.clone().json()).error;
      }
      return response;
    };
    true`);
  await clickLabel('确认应用所选角色');
  await browser('wait','--fn',`window.profileError && Array.from(document.querySelectorAll('dialog [role=status]')).some(s=>s.textContent===profileError)`);
  assert.equal(await js(`Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='确认应用所选角色').disabled`),'false');
  assert.equal(writes,1);
  assert.equal(await js(`document.querySelector('${selector}').selectedIndex`),'1');
  assert.match(await js('document.querySelector(".set-content").textContent'),/Persona beta/);
  assert.deepEqual(await readFile(settingsFile),settingsBytes);
  assert.deepEqual(loadSettings(root).get(),before);
  assert.deepEqual(settings.get(),before);
  await checkSources();
  await rmdir(settingsFile+'.tmp');
  await clickLabel('确认应用所选角色');
  await browser('wait','--text','所选角色已应用');
  const selected = {name:'Beta',persona:'Persona beta'};
  assert.deepEqual(JSON.parse(await js('window.profileRequests')),[selected,selected]);
  assert.deepEqual(loadSettings(root).get(),{...before,bot:{...before.bot,...selected}}); assert.equal(writes,2);
  // Stub only the OS directory chooser. Real File objects, allowlisted handle lookups and settings code run in Chromium.
  await js(`window.showDirectoryPicker=async opts=>{if(opts.mode!=='read')throw Error('mode');return {getFileHandle:async name=>{if(name==='routines.json')throw new DOMException('', 'NotFoundError');if(name!=='bots.json')throw Error('unexpected lookup');return {getFile:async()=>new File([${JSON.stringify(JSON.stringify(registry))}],name)}}}}; true`);
  await clickLabel('选择 MausBot 数据目录');
  await browser('wait','--fn',`document.querySelector('${selector}')?.options.length===3`);
  await browser('select',selector,'2'); assert.equal(writes,2);
  await clickLabel('确认应用所选角色'); await browser('wait','--text','所选角色已应用');
  assert.deepEqual(JSON.parse(await js('window.profileRequests')),[selected,selected,{name:'Gamma'}]);
  assert.deepEqual(loadSettings(root).get(),{...before,bot:{...before.bot,name:'Gamma',persona:'Persona beta'}}); assert.equal(writes,3);
  await checkSources();
  console.log('PASS: same-name preview, disabled draft, malformed input recovery, failed write and retry, profile-only updates, retained persona and byte-identical sources');
} finally {
  if (!embedded) await browser('close').catch(()=>{});
  await board.close(); await cron.stop(); db.close(); await rm(root,{recursive:true,force:true});
}