// Drive real Svelte disclosures against controlled responses from the authenticated workbench API.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {messagePage} from './next-message-fixture.mjs';

const turnId = '00000000-0000-4000-8000-000000000001';
const conversationId = 'fixture/session';
const list = { items: [], omitted: 0, availability: 'unavailable' };

const summary = (status = 'done') => ({ schemaVersion: 1, turnId, conversationId,
    launch: { trigger: 'manual', sessionOrigin: 'user' }, projectRules: null, dispatches: list, routes: list, injections: list,
    usage: { steps: list, totals: { totalTokens: 0, llmMs: 0, toolMs: null, unpricedSteps: 0, unpricedLegacyTurns: 0,
      costs: [{ amount: 0, currency: 'USD', estimated: false }] } }, result: { status, elapsedMs: 0, provenance: { journal: null } } });

/** Resolve requests explicitly so stale responses can be delivered after navigation and price updates. */
async function fixture(t){
  const page=await messagePage(t,{scripts:['run-why.js']});
  await page.evaluate(({turnId,conversationId})=>{
    window.requests=[];
    window.fetch=(path,init)=>new Promise(resolve=>{
      requests.push({path,init,reply:data=>resolve(Response.json(data))});
    });
    H.state.currentId=conversationId;
    H.fmt.dur=ms=>ms+' ms';
    H.actions={};
    H.showTurnWhy=true;
    const article=H.renderTurn({id:turnId,conversationId,status:'done',blocks:[]});
    document.getElementById('chat').append(article);
    window.details=article.querySelector('.turn-why');
    window.evidence=details.querySelector('[role=status]');
  },{turnId,conversationId});
  const view=page.locator('.turn-why [role=status]');
  const toggle=async open=>{
    await page.evaluate(open=>new Promise(resolve=>{
      details.addEventListener('toggle',()=>resolve(),{once:true});
      details.open=open;
    }),open);
  };
  const reply=(index,data)=>page.evaluate(async({index,data})=>{
    requests[index].reply(data);
    await new Promise(resolve=>setTimeout(resolve,0));
  },{index,data});
  return {page,view,toggle,reply};
}

test('per-turn explanation loads on demand and older requests cannot replace a later result',async t=>{
  const {page,view,toggle,reply}=await fixture(t);
  assert.equal(await page.evaluate(()=>requests.length),0);
  await toggle(true);await toggle(false);await toggle(true);
  const calls=await page.evaluate(()=>requests.map(r=>({path:r.path,init:r.init})));
  assert.deepEqual(calls.map(r=>r.path),Array(2).fill(`/api/chat/conversations/fixture%2Fsession/turns/${turnId}/why`));
  assert.equal(calls[0].init.headers.Authorization,'Bearer fixture');
  assert.equal(calls[0].init.method,'GET');
  await reply(1,summary());
  assert.match(await view.textContent(),/Tokens 0.*LLM 0 ms.*工具 未记录.*0 USD/s);
  await page.evaluate(()=>{window.original=evidence.firstElementChild;});
  await reply(0,summary('stale'));
  assert.equal(await page.evaluate(()=>evidence.firstElementChild===original),true);
  assert.doesNotMatch(await view.textContent(),/stale/);
});

test('per-turn explanation ignores a detached view and rejects a mismatched response',async t=>{
  const {page,view,toggle,reply}=await fixture(t);
  await toggle(true);
  await page.evaluate(()=>details.remove());
  await reply(0,summary());
  assert.equal(await page.evaluate(()=>evidence.children.length),0);
  await page.evaluate(()=>document.querySelector('#chat article').append(details));
  await toggle(false);await toggle(true);
  await reply(1,{...summary(),turnId:'other-turn'});
  assert.equal(await view.locator(':scope > *').count(),0);
  assert.match(await view.textContent(),/重新展开/);
});

test('an open turn explanation refreshes the amount without clearing the current evidence',async t=>{
  const {page,view,toggle,reply}=await fixture(t);
  await toggle(true);
  const value=summary();
  const billed=amount=>({...value,usage:{...value.usage,totals:{...value.usage.totals,costs:[{amount,currency:'USD',estimated:false}]}}});
  await reply(0,billed(0.3));
  assert.match(await view.textContent(),/0\.3 USD/);
  assert.ok(await page.evaluate(()=>{
    const previous=evidence.firstElementChild;
    details.dispatchEvent(new Event('pricechange'));
    return !!previous&&previous===evidence.firstElementChild;
  }));
  await reply(1,billed(0));
  assert.match(await view.textContent(),/0 USD/);
  assert.doesNotMatch(await view.textContent(),/0\.3 USD/);
});

test('automation explanation renders shared turn evidence and retains automation details',async t=>{
  const {page,reply}=await fixture(t);
  const launchEvent = { seq: 7, eventId: 'fixture-launch' };
  const run = {
    runId: 'fixture-run', checkpointRef: 'fixture-checkpoint',
    trigger: { source: 'workbench', type: 'conversation.created', raw: '{"type":"conversation.created"}' },
    memory: [{ ref: 'fixture-memory', scope: 'project' }],
    steps: [{ label: 'fixture-step' }],
  };
  const evidence = { ...summary(),
    launch: { trigger: 'automation', sessionOrigin: 'automation', runId: run.runId, ruleVersion: 3, event: launchEvent },
    projectRules: { entry: 'fixture-rules', ruleVersion: 2, event: { seq: 8, eventId: 'fixture-project-rules' } },
  };
  await page.evaluate(id=>{
    const container=document.createElement('section');
    document.body.append(container);
    window.pending=H.runWhy.mount(container).show(id);
  },run.runId);
  assert.equal(await page.evaluate(()=>requests[0].path),`/api/chat/why/${run.runId}`);
  await reply(0,{...run,evidence});
  await page.evaluate(()=>window.pending);
  const rendered=page.locator('.automation-why-output .automation-lineage'),shared=rendered.locator('.turn-why-view');
  assert.match(await shared.locator('[title="#7 fixture-launch"]').textContent(),/触发 自动化.*会话来源 自动化.*fixture-run.*3/);
  assert.match(await shared.locator('[title="#8 fixture-project-rules"]').textContent(),/fixture-rules.*2/);
  assert.match(await shared.textContent(),/Tokens 0.*0 USD/);
  assert.equal(await rendered.locator('dt',{hasText:'启动事件'}).count(),0);
  for(const text of ['fixture-checkpoint',run.trigger.raw,'fixture-memory · project','fixture-step']){
    assert.ok(await rendered.evaluate((el,text)=>Array.from(el.querySelectorAll('*')).some(n=>n.textContent===text),text),text);
  }
  for(const [legacyEvidence,launchValue] of [[null,'—'],[{launch:{event:launchEvent}},'fixture-launch']]){
    const facts=await page.evaluate(run=>{
      const fallback=H.runWhy.render(run);
      return {shared:!!fallback.querySelector('.turn-why-view'),rows:[...fallback.querySelectorAll('dl > *')].map(el=>[el.localName,el.textContent])};
    },{...run,evidence:legacyEvidence});
    assert.equal(facts.shared,false);
    const launchRow=facts.rows.findIndex(([tag,text])=>tag==='dt'&&text==='启动事件');
    assert.ok(launchRow>=0);
    assert.deepEqual(facts.rows[launchRow+1],['dd',launchValue]);
  }
});

test('why separates main request structure from measured cache reads, including missing and zero',async t=>{
  const {page}=await fixture(t);
  const wirePrefix = { cause: 'tools_changed', toolBytes: 72, systemBytes: 35, messageBytes: 91,
    payload: 'private-body', modelId: 'private-model', toolsHash: 'private-hash' };
  const render = async (patch, origin = 'user') => {
    const data = summary();
    data.launch.sessionOrigin = origin;
    data.usage.steps = { items: [{ stage: 'main', usageId: 'step', wirePrefix, cacheRead: 0, ...patch }] };
    return page.evaluate(d=>[...H.whySummary(d).querySelectorAll('li')].find(node=>node.textContent.startsWith('ID step')).textContent,data);
  };
  const measured = await render({ reportedCacheRead: 17, cacheRead: 17 });
  assert.match(measured, /首个变化.*工具.*工具 72.*系统 35.*消息 91.*字节/);
  assert.match(measured, /服务实报 17 tokens/);
  assert.doesNotMatch(measured, /private|命中|节省|失效/);
  assert.match(await render({ reportedCacheRead: 0 }), /服务实报 0 tokens/);
  for (const reportedCacheRead of [null, undefined, -1, 17, 'private-count']) {
    const text = await render({ reportedCacheRead });
    assert.match(text, /服务未上报.*未知/);
    assert.doesNotMatch(text, /服务实报|缓存读 0|private/);
  }
  assert.match(await render({ wirePrefix: { ...wirePrefix, cause: 'unchanged' } }), /前缀未变/);
  for (const prefix of [undefined, { ...wirePrefix, cause: 'private-change' }, { ...wirePrefix, toolBytes: 'private' }]) {
    assert.doesNotMatch(await render({ wirePrefix: prefix }), /首个变化|private|工具 72/);
  }
  assert.doesNotMatch(await render({ stage: 'child', reportedCacheRead: 0 }), /首个变化|服务实报/);
  assert.doesNotMatch(await render({}, 'automation'), /首个变化|工具 72/);
});
