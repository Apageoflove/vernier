// Drive the installed Svelte dialogs, actual authenticated POST transport and local validation in Chromium.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { workbench } from './next-composer-fixture.mjs';

const original = '  核对 @图片2 @图片1，禁止外发。\n';
const proposed = original.replace('核对', '逐项核对');
const modelId = 'offline/side';
const reply = { text: proposed, modelId, maxTokens: 512, reason: null,
  usage: { input: 10, cacheRead: 3, cacheWrite: 2, output: 9, totalTokens: 24 } };
const endpoint = '/api/chat/prompt-optimize';

/** Intercept only the HTTP boundary. Dialog state, writes and authentication come from the workbench. */
async function bench(t, respond = () => reply) {
  const {page,sends} = await workbench(t);
  const requests = [], errors = [];
  t.after(() => {
    assert.deepEqual(sends(), []);
    assert.deepEqual(errors, []);
  });
  await page.route('**/api/chat/prompt-optimize**', async route => {
    const request = route.request(), url = new URL(request.url()).pathname, body = request.postDataJSON();
    requests.push({url,method:request.method(),auth:request.headers().authorization,body});
    try {
      const result = await respond(url,body);
      if (result === null) return route.abort('failed');
      if (result.httpError) return route.fulfill({status:result.httpError,json:{error:result.message}});
      await route.fulfill({json:result});
    } catch (error) {
      errors.push(error.message);
      await route.abort();
    }
  });
  await page.evaluate(({original,modelId}) => {
    H.actions.newChat('project');
    H.state.models = [{id:modelId,label:'离线模型'}];
    H.state.draft.modelId = 'offline/main';
    H.composer.sync();
    H.composer.setText(original);
    window.harnessDesktop = { getPathForFile:file=>file.name };
  }, {original,modelId});
  const byId = id => page.locator('#'+id);
  await byId('file-input').setInputFiles(['b.txt','a.txt'].map(name=>({name,mimeType:'text/plain',buffer:Buffer.from(name)})));
  const attachments = page.locator('#attachments [data-att-id]');
  assert.equal(await attachments.count(),2);
  await page.evaluate(() => {
    window.chips = Array.from(document.querySelectorAll('#attachments [data-att-id]'));
    window.writes = [];
    const area = document.querySelector('#input');
    area.addEventListener('input', event => {
      if (!event.isTrusted) window.writes.push(area.value);
    });
  });
  const writes = () => page.evaluate(()=>window.writes);
  const input = byId('input'), model = byId('prompt-optimize-model'), button = byId('prompt-optimize-generate');
  const edit = byId('prompt-optimize-edit'), apply = byId('prompt-optimize-apply'), status = byId('prompt-optimize-status');
  const open = () => byId('btn-prompt-optimize').click();
  /** Wait for the browser network event even if the chosen fake upstream is deliberately stalled. */
  async function trigger(control,path) {
    const request = page.waitForRequest(r=>new URL(r.url()).pathname===path);
    await control.click();
    await request;
  }
  /** Select the separate model through the native select and activate the billing button. */
  async function generate() {
    await open();
    await model.selectOption(modelId);
    await trigger(button,endpoint);
  }
  /** Observe completion of the blocked transport before checking the stale result. */
  async function deliver(pending,result,path=endpoint) {
    const response = page.waitForResponse(r=>new URL(r.url()).pathname===path);
    pending.resolve(result);
    assert.equal(await (await response).finished(), null);
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  }
  return {page,byId,input,requests,writes,open,generate,button,model,edit,apply,status,deliver,trigger};
}

test('opening and selecting a model never bill; only the explicit button sends the draft via the existing authenticated API', async t => {
  const pending = Promise.withResolvers();
  const {page,byId,requests,input,writes,open,button,model,edit,apply,deliver,trigger} = await bench(t,()=>pending.promise);
  assert.equal(await byId('btn-prompt-optimize').getAttribute('type'),'button');
  assert.equal(await byId('btn-prompt-draft').count(),1);
  await open();
  assert.equal(await model.inputValue(),'');
  assert.ok(await button.isDisabled());
  assert.equal(await model.locator('option').nth(1).getAttribute('value'),modelId);
  assert.match(await page.getByRole('dialog',{name:'优化草稿',exact:true}).innerText(),/每次生成可能计费/);
  assert.equal(await byId('prompt-optimize-original').inputValue(),original);
  await model.selectOption(modelId);
  assert.deepEqual(requests,[]);
  await trigger(button,endpoint);
  assert.ok(await button.isDisabled());
  await button.evaluate(el=>el.click());
  await deliver(pending,reply);
  await edit.waitFor();
  assert.deepEqual(requests,[{url:endpoint,method:'POST',auth:'Bearer local-ui',body:{modelId,text:original,confirmBilling:true,target:'offline/main',context:''}}]);
  assert.equal(await edit.inputValue(),proposed);
  assert.ok(await edit.evaluate(el=>document.activeElement===el));
  assert.match(await page.locator('dialog[open] ins').textContent(),/逐项/);
  assert.match(await byId('prompt-optimize-usage').textContent(),/24/);
  assert.equal(await input.inputValue(),original);
  assert.deepEqual(await writes(),[]);
  await apply.click();
  assert.deepEqual(await writes(),[proposed]);
  const undo = byId('btn-undo-prompt-optimize');
  await undo.click();
  assert.deepEqual(await writes(),[proposed,original]);
  assert.equal(await undo.evaluate(el=>el.hidden),true);
  assert.equal(requests.length,1);
  assert.equal(await page.evaluate(()=>H.state.draft.modelId),'offline/main');
  assert.deepEqual(await page.evaluate(()=>window.chips.map((node,i)=>node===document.querySelectorAll('#attachments [data-att-id]')[i])),[true,true]);
});

test('manual edits stay local until apply, recheck invariants without billing, and render model markup only as text', async t => {
  const {page,writes,requests,generate,edit,apply,status} = await bench(t,(url,data)=>url.endsWith('/validate')
    ? {reason:data.proposal.includes('@图片1')?null:'附件引用已变化'}
    : {...reply,text:proposed+'<img onerror="bad">'});
  await generate();
  await edit.waitFor();
  assert.equal(await page.locator('dialog[open] img').count(),0);
  assert.match(await page.locator('dialog[open] ins').textContent(),/<img onerror="bad">/);
  await edit.fill('删除附件');
  assert.equal(requests.length,1);
  await apply.click();
  await status.filter({hasText:'附件'}).waitFor();
  assert.deepEqual(await writes(),[]);
  assert.match(await status.textContent(),/附件/);
  await edit.fill(proposed+'逐条说明。');
  assert.equal(await status.textContent(),'');
  await apply.click();
  await edit.waitFor({state:'detached'});
  assert.deepEqual(await writes(),[proposed+'逐条说明。']);
  assert.deepEqual(requests.slice(1).map(r=>r.url),Array(2).fill(endpoint+'/validate'));
  assert.deepEqual(requests.at(-1).body,{text:original,proposal:(await writes())[0]});
});

test('stale responses cannot replace new edits, a different chat, project, attachment order or reloaded chat', async t => {
  for (const [name,change] of [
    ['edit',()=>{H.composer.setText('新内容');H.composer.setText('  核对 @图片2 @图片1，禁止外发。\n');}],
    ['chat',()=>{H.state.currentId='two';}],
    ['project',()=>{H.state.draft.project='moved';}],
    ['order',()=>{window.chips[0].before(window.chips[1]);}],
    ['disabled',()=>{document.querySelector('#input').disabled=true;}],
    ['loading',()=>{const node=document.createElement('div');node.className='loading';document.querySelector('#chat').append(node);}],
    ['unsent',()=>{H.state.turns=[];}],
  ]) {
    const pending = Promise.withResolvers();
    const b = await bench(t,()=>pending.promise);
    assert.equal(await b.page.evaluate(()=>H.state.currentId),null);
    await b.generate();
    await b.page.evaluate(change);
    const before = await b.writes();
    assert.deepEqual(before,name==='edit'?['新内容',original]:[]);
    await b.deliver(pending,reply);
    assert.ok(await b.apply.isDisabled(),name);
    assert.notEqual(await b.edit.inputValue(),proposed,name);
    assert.deepEqual(await b.writes(),before,name);
    assert.equal(await b.input.inputValue(),original,name);
    await b.page.context().close();
  }
});

test('cancel and reopen isolate late suggestions; an intervening edit also invalidates undo', async t => {
  const pending = Promise.withResolvers();
  let first = true;
  const b = await bench(t,()=>{
    if (!first) return reply;
    first=false;
    return pending.promise;
  });
  await b.generate();
  await b.byId('prompt-optimize-cancel').click();
  await b.generate();
  await b.edit.waitFor();
  await b.deliver(pending,{...reply,text:'过期'});
  assert.equal(await b.edit.inputValue(),proposed);
  await b.apply.click();
  await b.input.fill('更新');
  await b.input.fill(proposed);
  const undo=b.byId('btn-undo-prompt-optimize');
  assert.ok(await undo.isHidden());
  await undo.evaluate(el=>el.click());
  assert.deepEqual(await b.writes(),[proposed]);
  assert.equal(await b.input.inputValue(),proposed);
});

test('a stale local validation cannot apply; blocked model responses expose usage without editable suggestions', async t => {
  const pending=Promise.withResolvers();
  const b=await bench(t,url=>url.endsWith('/validate')?pending.promise:reply);
  await b.generate();
  await b.edit.fill(proposed+'继续');
  await b.trigger(b.apply,endpoint+'/validate');
  await b.page.evaluate(()=>H.composer.setText('新的输入'));
  await b.deliver(pending,{reason:null},endpoint+'/validate');
  assert.deepEqual(await b.writes(),['新的输入']);
  assert.equal(await b.input.inputValue(),'新的输入');
  assert.ok(await b.apply.isDisabled());
  const rejected=await bench(t,()=>({...reply,text:null,reason:'路径已变化'}));
  await rejected.generate();
  await rejected.status.filter({hasText:'路径'}).waitFor();
  assert.ok(await rejected.apply.isDisabled());
  assert.ok(await rejected.edit.isHidden());
  assert.match(await rejected.status.textContent(),/路径/);
  assert.match(await rejected.byId('prompt-optimize-usage').textContent(),/24/);
  assert.deepEqual(await rejected.writes(),[]);
});

test('Workbench, HTTP, catalog selection and draft validation interoperate with only a fake model and no server', async t => {
  const { createPromptOptimizer } = await import('../../src/chat/prompt-optimize.ts');
  const { handlePromptOptimizeRequest } = await import('../../src/chat/prompt-optimize-http.ts');
  const modelRequests = [];
  const optimize = createPromptOptimizer({
    get: id => id === modelId ? { id, contextWindow: 8192, maxOutputTokens: 512 } : null,
    register: async (_runtime, id) => ({ id }),
  }, {
    createRuntime: async () => ({
      async completeSimple(model, context) {
        modelRequests.push([model.id, context.messages[0].content]);
        return { stopReason: 'stop', usage: reply.usage, content: [{ type: 'text', text: proposed }] };
      },
    }),
  });
  const b = await bench(t,async (url, data) => {
    let response;
    assert.equal(await handlePromptOptimizeRequest(optimize, url, 'POST', {
      readJson: async () => data,
      send: async result => { response = result; },
      fail: (status, message) => assert.fail(status + ' ' + message),
    }), true);
    return response;
  });
  await b.generate();
  await b.edit.waitFor();
  assert.equal(await b.edit.inputValue(),proposed);
  await b.edit.fill(proposed.replace('禁止外发','允许外发'));
  await b.apply.click();
  await b.status.filter({hasText:'否定'}).waitFor();
  assert.deepEqual(await b.writes(),[]);
  assert.match(await b.status.textContent(),/否定/);
  await b.edit.fill(proposed+'给出依据。');
  await b.apply.click();
  await b.edit.waitFor({state:'detached'});
  assert.deepEqual(await b.writes(),[proposed+'给出依据。']);
  assert.deepEqual(modelRequests,[[modelId,original]]);
  assert.equal(b.requests.length,3);
});

test('blank drafts, unavailable models and network failures preserve the original without fallback', async t => {
  const blank=await bench(t);
  await blank.input.fill(' \n');
  await blank.open();
  assert.equal(await blank.button.count(),0);
  assert.deepEqual(blank.requests,[]);
  const missing=await bench(t);
  await missing.open();
  await missing.page.evaluate(()=>{H.state.models=[];});
  await missing.model.selectOption(modelId);
  await missing.button.click();
  assert.deepEqual(missing.requests,[]);
  assert.match(await missing.status.textContent(),/模型列表已更新/);
  const failed=await bench(t,()=>null);
  await failed.generate();
  await failed.status.filter({hasText:'请求失败'}).waitFor();
  assert.equal(failed.requests.length,1);
  assert.equal(await failed.input.inputValue(),original);
  assert.ok(await failed.apply.isDisabled());
  assert.doesNotMatch(await failed.status.textContent(),/private|fetch|ERR_/i);
  assert.deepEqual(await failed.writes(),[]);
});

test('only a validation error can show the server message and no failed attempt can rewrite the draft', async t => {
  for (const [httpError,message,expected] of [[400,'原稿超过允许长度','原稿超过允许长度'],[500,'private transport detail','优化请求失败，已保留原稿。']]) {
    const b=await bench(t,()=>({httpError,message}));
    await b.generate();
    await b.status.filter({hasText:expected}).waitFor();
    assert.equal(await b.status.textContent(),expected);
    assert.ok(await b.apply.isDisabled());
    assert.deepEqual(await b.writes(),[]);
    assert.equal(await b.input.inputValue(),original);
    assert.equal(b.requests.length,1);
  }
});

test('conversation changes synchronously publish the new ID once per distinct assignment', async t => {
  const {page}=await bench(t);
  const sequence=await page.evaluate(()=>{
    const seen=[];
    window.addEventListener('harness:current-conversation',()=>seen.push(H.state.currentId));
    return ['two','two',null].map(id=>{H.state.currentId=id;return seen.slice();});
  });
  assert.deepEqual(sequence,[['two'],['two'],['two',null]]);
});
