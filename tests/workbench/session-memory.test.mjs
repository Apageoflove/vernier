// Exercise the authenticated session inspector through the production Svelte composer.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {messagePage} from './next-message-fixture.mjs';

// Runs in an isolated Chromium page with the production HTML, composer, auth and replay helpers.
async function exercise() {
  const H = window.H, S = H.state;
  const check = (ok, message) => { if (!ok) throw Error(message); };
  const tick = () => new Promise(resolve => setTimeout(resolve, 5));
  let enabled = true, fail = false, release;
  const text = '<b>synthetic memory</b>';
  const snapshot = { bytes: 9, budgetBytes: 100, scopes: [{ scope: 'project', bytes: 9, budgetBytes: 40 }],
    entries: ['visible', 'restricted', null].map(sourceRef => ({ scope: 'project', text, sourceRef })) };
  const payload = () => ({ conversationId: 'a', enabled, retrieval: { mode: 'sqlite-fts', degraded: false }, lastInjection: snapshot });
  const requests = [];
  window.fetch = async (path, init) => {
    requests.push([path, init]);
    if (path.endsWith('/source/visible')) return Response.json({seq:8,type:'turn',ts:'fixture'});
    if (path.endsWith('/source/restricted')) return Response.json({}, {status:404});
    if (path.endsWith('/replay')) throw Error('unexpected full replay');
    if (init.method === 'PATCH') {
      if (fail) return new Response(null, {status: 403});
      enabled = JSON.parse(init.body).enabled;
      return Response.json({ enabled });
    }
    if (path.includes('/b/')) return Response.json({conversationId:'b', enabled:true, retrieval: { mode: 'sqlite-fts', degraded: true }, lastInjection:null});
    if (release === null) await new Promise(r => { release = r; });
    return Response.json(payload());
  };
  S.currentId = 'a'; S.commands = [{name:'memory',description:'memory'}];
  H.running = () => false; H.current = () => null; H.project = () => '';
  H.composer.init();
  async function slash() {
    const input = document.querySelector('#input'); input.value='/memory'; input.focus();
    input.dispatchEvent(new Event('input',{bubbles:true}));
    await tick();
    const item=document.querySelector('#popup .pop-item');
    check(item?.textContent.includes('/memory'),'actual slash completion');
    item.click();
  }
  const dialog = () => document.querySelector('dialog[open]');
  await slash(); await tick();
  check(dialog().innerText.includes('共享总预算 100 字节'), 'shared budget');
  check(dialog().innerText.includes(text), 'actual content');
  check(dialog().innerText.includes('project · 旧版条目用量 9 字节'), 'legacy scope receipt');
  check(!dialog().innerText.includes('40 字节'), 'no scope quota');
  check(dialog().innerText.includes('本地 SQLite FTS（关键词）') && !dialog().innerText.includes('已降级'), 'default FTS');
  check(!dialog().querySelector('li b'), 'memory text escaped');
  const buttons = dialog().querySelectorAll('li button'); buttons[0].click(); buttons[1].click(); await tick();
  check(dialog().innerText.includes('#8 · turn · fixture'), 'exact event');
  check(dialog().innerText.includes('没有可查看的出处事件') && !dialog().innerText.includes('hidden'), 'event permission');
  fail=true; dialog().querySelector('input').click(); await tick();
  check(dialog().querySelector('input').checked && dialog().innerText.includes('403'), 'failed write rollback');
  delete snapshot.scopes[0].budgetBytes;
  fail=false; dialog().querySelector('input').click(); await tick();
  check(!enabled && !dialog().querySelector('input').checked, 'saved switch');
  check(dialog().innerText.includes('project · 实际用量 9 字节'), 'current scope receipt');
  const patch=requests.find(([path,init]) => path === '/api/chat/conversations/a/memory' && init.method === 'PATCH');
  check(patch && patch[1].body === '{"enabled":false}', 'session patch');
  check(requests.every(([,init]) => init.headers.Authorization === 'Bearer fixture'), 'authenticated requests');
  dialog().querySelector('.modal-actions button:last-child').click(); release=null; await slash(); await tick();
  S.currentId='b'; H.composer.loadDraft('b'); check(!dialog(), 'switch closes old view'); await slash(); await tick(); release(); await tick();
  check(dialog().innerText.includes('尚无实发') && !dialog().innerText.includes(text), 'late session response discarded');
  check(dialog().innerText.includes('本地 SQLite FTS（关键词）；适配器不可用，已降级'), 'fallback visible before first injection');
  let destination; H.settings={open: tab => {destination=tab;}}; dialog().querySelector('.modal-actions button').click();
  check(destination==='learning' && !dialog(), 'global learning entry');

  S.currentId = 'a';
  H.composer.loadDraft('a');
  let resolveOldRead, resolveOldWrite, failWrite = false, currentValue = true;
  const key = 'hook:UserPromptSubmit';
  const controls = () => [{key,label:'提交消息附注',enabled:currentValue}];
  const view = (conversationId, turn) => Response.json({conversationId,controls:controls(),turn});
  const history = id => ({id,disabled:[],rows:[{seq:17,source:'rules',entry:'AGENTS.md',agentId:'main',bytes:51,tokens:13}]});
  window.fetch = async (path, init) => {
    if (path.endsWith('/a/injections/slow')) {
      await new Promise(resolve => { resolveOldRead = resolve; });
      return view('a', history('slow'));
    }
    if (path.endsWith('/b/injections/legacy')) return view('b',null);
    if (path.endsWith('/a/injections/current')) return view('a',history('current'));
    if (path.endsWith('/a/injections') && init.method === 'PATCH') {
      const body = JSON.parse(init.body);
      check(body.key === key && body.enabled === false, 'scoped PATCH body');
      if (failWrite) return new Response(null,{status:403});
      await new Promise(resolve => { resolveOldWrite = resolve; });
      currentValue = false;
      return view('a',null);
    }
    throw Error(`unexpected request ${path}`);
  };
  H.sessionMemory.openInjections('slow'); await tick();
  S.currentId = 'b'; H.composer.loadDraft('b');
  H.sessionMemory.openInjections('legacy'); await tick(); resolveOldRead(); await tick();
  check(dialog().innerText.includes('未知') && !dialog().innerText.includes('AGENTS.md'), 'late turn read cannot fill legacy view');
  S.currentId = 'a'; H.composer.loadDraft('a');
  const turn = H.renderTurn({id:'current',conversationId:'a',startedAt:'2026-01-01',endedAt:'2026-01-01',status:'done',blocks:[],userText:'fixture'});
  document.body.append(turn);
  [...turn.querySelectorAll('button')].find(button => button.textContent === '本轮注入').click(); await tick();
  check(dialog().innerText.includes('#17 · rules · AGENTS.md · 51 字节 · 13 tokens'), 'render applied receipt');
  failWrite = true; dialog().querySelector('input').click(); await tick();
  check(dialog().querySelector('input').checked && dialog().innerText.includes('403'), 'failed scoped write rollback');
  failWrite = false; dialog().querySelector('input').click(); await tick();
  S.currentId = 'b'; H.composer.loadDraft('b'); H.sessionMemory.openInjections('legacy'); await tick();
  resolveOldWrite(); await tick();
  check(dialog().querySelector('input').checked && dialog().innerText.includes('未知'), 'late write cannot replace new session');
  S.currentId = 'a'; H.composer.loadDraft('a'); H.sessionMemory.openInjections('current'); await tick();
  check(!dialog().querySelector('input').checked && dialog().innerText.includes('AGENTS.md'), 'persisted next-turn setting and history displayed independently');

  const memoryKey = 'memory:' + 'a'.repeat(64);
  let noteEnabled = true;
  window.fetch = async (path, init) => {
    if (path.endsWith('/a/memory')) return Response.json({...payload(),enabled:true,lastInjection:{...snapshot,entries:[{scope:'project',text,switchKey:memoryKey}]}});
    if (path.endsWith('/a/injections')) {
      if (init.method === 'PATCH') {
        const body = JSON.parse(init.body);
        check(body.key === memoryKey && body.enabled === false, 'specific memory receipt key');
        noteEnabled = false;
      }
      return Response.json({conversationId:'a',controls:noteEnabled ? [] : [{key:memoryKey,enabled:false}],turn:null});
    }
    throw Error(`unexpected request ${path}`);
  };
  H.sessionMemory.open(); await tick();
  const note = () => dialog().querySelector('li label input');
  check(note().checked, 'visible recorded memory has an individual control');
  note().click(); await tick();
  check(!note().checked && dialog().querySelector('input').checked && dialog().innerText.includes(text), 'single note off with master enabled and original receipt intact');
}

test('/memory inspects actual session entries and visible event references', async t => {
  const page=await messagePage(t,{scope:'Composer'});
  await page.evaluate(exercise);
  assert.equal(await page.locator('dialog[open] li label input').isChecked(),false);
});
