// Exercise the Svelte picker in Chromium with real Composer controls and the authenticated API client.
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {test,before} from 'node:test';
import {tmpRoot} from '../helpers/platform.ts';
import {localChromium} from '../../src/workbench/preview-chromium.ts';
import {requirePlaywrightRoot} from './playwright-root.mjs';
import {bundle} from './next-retrieve-fixture.mjs';

const read = file => readFileSync(new URL('../../workbench/'+file,import.meta.url),'utf8');
const root = mkdtempSync(join(tmpRoot,'next-library-'));
const entry = join(root,'test-entry.js');
const modulePath = join(requirePlaywrightRoot(),'playwright/node_modules/playwright/index.mjs');
const {chromium} = await import(pathToFileURL(modulePath));
const title = '附加知识栏目';

before(async () => {
  writeFileSync(entry,await bundle(`
    import {installComposer} from './composer-main.ts';
    import {installLibraryPicker} from './library-picker.ts';
    installComposer(window.H);
    installLibraryPicker(window.H);
    installLibraryPicker(window.H);
    window.H.composer.init();
    window.H.composer.setText('原始输入');
  `));
});

/** A routed origin lets the real API client build its headers without starting a service. */
async function setup(t) {
  const executablePath = localChromium();
  assert.ok(executablePath,'Local Chromium required');
  const browser = await chromium.launch({executablePath,headless:true,args:['--disable-background-networking','--disable-breakpad','--disk-cache-dir='+join(root,'cache')]});
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:400,height:800},serviceWorkers:'block'});
  page.setDefaultTimeout(3500);
  const calls = [], errors = [];
  page.on('pageerror',error=>errors.push(error.message));
  t.after(()=>assert.deepEqual(errors,[]));
  const replies = {};
  await page.route('**/*', async route=>{
    const request = route.request(), url = new URL(request.url());
    if (url.origin!=='https://workbench.invalid') return route.abort();
    if (url.pathname==='/') return route.fulfill({contentType:'text/html',body:read('index.html').replace(/<(?:script|link)\b[^>]*>(?:<\/script>)?/g,'')});
    const catalog = url.pathname==='/api/chat/knowledge';
    if (!catalog && url.pathname!=='/api/chat/knowledge/attachment') return route.abort();
    const body = catalog ? Object.fromEntries(url.searchParams) : request.postDataJSON();
    calls.push({method:request.method(),auth:request.headers().authorization,body});
    const projectId = 'project-'+body.sessionId;
    if (catalog) return route.fulfill(replies.catalog || {json:{projectId,items:['b','a','a',...Array.from({length:8},(_,i)=>String(i))]
      .map(libraryId=>({libraryId,filename:'not-authorized.md'}))}});
    if (replies.preview) return route.fulfill(await replies.preview(body));
    return route.fulfill({json:{...body,projectId,files:body.libraryIds.map(libraryId=>({libraryId,filename:body.sessionId+'.md'}))}});
  });
  await page.goto('https://workbench.invalid/#key=fixture-only');
  for (const css of ['app.css','tokens.css','components.css','workspace.css']) await page.addStyleTag({content:read(css)});
  for (const file of ['api.js','ui.js']) await page.addScriptTag({content:read(file)});
  await page.evaluate(()=>{
    H.state.settings={};
    H.state.convs.set('one',{id:'one',project:'first',origin:'user'});
    H.state.convs.set('two',{id:'two',project:'second',origin:'user'});
    H.state.currentId='one';
    Object.assign(H,{current:()=>H.state.convs.get(H.state.currentId),project:()=>H.current()?.project,
      running:()=>H.current()?.lastStatus==='running',actions:{},panels:{reset(){}}});
    document.getElementById('chat-view').hidden=false;
  });
  await page.addScriptTag({path:entry});
  const plus=page.locator('#btn-composer-tools');
  const dialog=page.getByRole('dialog',{name:title,exact:true});
  const option=name=>dialog.getByRole('checkbox',{name,exact:true});
  const button=name=>dialog.getByRole('button',{name,exact:true});
  /** Use the real popover, not a direct controller call. */
  async function open(){
    if(!await page.locator('#composer-tools').isVisible())await plus.press('Enter');
    await page.getByRole('button',{name:title,exact:true}).press('Enter');
    await dialog.waitFor();
  }
  /** Confirm precisely the choices for which the host returned a manifest. */
  async function apply(){
    await button('预览目录').click();
    await button('用于下一轮').click();
    await dialog.waitFor({state:'hidden'});
  }
  return {page,plus,dialog,option,button,open,apply,calls,replies};
}

test('catalog and preview retry independently, suppress untrusted names and preserve the draft',async t=>{
  const {page,plus,dialog,option,button,open,apply,calls,replies}=await setup(t);
  replies.catalog={status:403,json:{error:'目录不可用'}};
  await open();
  await dialog.getByText('目录不可用').waitFor();
  assert.equal(await button('用于下一轮').isEnabled(),false);
  delete replies.catalog;
  await button('重新读取').click();
  await option('a').waitFor();
  assert.equal(await dialog.getByRole('checkbox').count(),10);
  assert.doesNotMatch(await dialog.textContent(),/not-authorized/);
  await option('b').check();
  for(let i=0;i<7;i++)await option(String(i)).check();
  assert.equal(await option('a').isDisabled(),true);
  for(let i=0;i<7;i++)await option(String(i)).uncheck();
  replies.preview=()=>({status:403,json:{error:'栏目不可用'}});
  await button('预览目录').click();
  await dialog.getByText('栏目不可用').waitFor();
  assert.ok(await option('b').isChecked());
  assert.equal(await button('用于下一轮').isDisabled(),true);
  delete replies.preview;
  await button('预览目录').click();
  await dialog.getByText('one.md',{exact:true}).waitFor();
  assert.equal(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth&&el.getBoundingClientRect().width<innerWidth),true);
  await option('a').check();
  assert.equal(await button('用于下一轮').isDisabled(),true);
  await apply();
  assert.equal(await plus.evaluate(el=>el===document.activeElement),true);
  assert.equal(await page.locator('#input').inputValue(),'原始输入');
  assert.equal(await page.locator('#knowledge-attachment-status').textContent(),'下一轮已选 2 个栏目');
  assert.deepEqual(calls.map(c=>c.method),['GET','GET','POST','POST','POST']);
  assert.ok(calls.every(c=>c.auth==='Bearer fixture-only'));
  assert.deepEqual(calls.at(-1).body,{sessionId:'one',libraryIds:['a','b']});
});

test('malformed, out-of-order and stale previews cannot be staged or reveal a filename',async t=>{
  const {page,dialog,open,option,button,replies}=await setup(t);
  await open();
  await option('a').check();
  await option('b').check();
  const file={libraryId:'a',filename:'private.md'};
  for (const patch of [{projectId:'elsewhere'},{sessionId:'other'},{libraryIds:['b','a']},
    {files:[{...file,libraryId:'other'}]},{files:Array(21).fill(file)},{files:[{libraryId:'b'}]}]){
    replies.preview=body=>({json:{...body,projectId:'project-one',files:[file],...patch}});
    await button('预览目录').click();
    await dialog.getByText(/预览与当前会话或选择不匹配/).waitFor();
    assert.doesNotMatch(await dialog.textContent(),/private\.md/);
    assert.ok(await button('用于下一轮').isDisabled());
  }
  const {promise,resolve}=Promise.withResolvers();
  replies.preview=()=>promise;
  const sent=page.waitForRequest(r=>r.url().endsWith('/attachment'));
  await button('预览目录').click();await sent;
  await option('a').uncheck();
  const done=page.waitForResponse(r=>r.url().endsWith('/attachment'));
  resolve({json:{projectId:'project-one',sessionId:'one',libraryIds:['a','b'],files:[file]}});
  await done;
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert.ok(await button('用于下一轮').isDisabled());
  assert.doesNotMatch(await dialog.textContent(),/private\.md/);
  delete replies.preview;
  await button('预览目录').click();
  await dialog.getByText('one.md',{exact:true}).waitFor();
  await page.evaluate(()=>H.state.currentId='two');
  await dialog.waitFor({state:'hidden'});
  await open();
  assert.equal(await option('b').isChecked(),false);
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});
});

test('immutable tickets survive refusal, reject duplicates and stale acknowledgements, and distinguish [] from default',async t=>{
  const {page,open,apply,option,button}=await setup(t);
  await open();await option('a').check();await apply();
  const first=await page.evaluate(()=>{
    const a=H.knowledgeAttachment;
    window.oldTicket=a.beginSend();
    const ids=a.libraryIdsForSend(oldTicket,H.current());
    return [Object.isFrozen(oldTicket),Object.isFrozen(ids),ids];
  });
  assert.deepEqual(first,[true,true,['a']]);
  await assert.rejects(page.evaluate(()=>H.knowledgeAttachment.beginSend()),/正在随消息发送/);
  await page.evaluate(()=>H.knowledgeAttachment.finishSend(oldTicket,false));
  assert.equal(await page.evaluate(()=>H.knowledgeAttachment.beginSend('steer')),undefined);
  assert.equal(await page.evaluate(()=>H.knowledgeAttachment.beginSend('followUp')),undefined);
  await page.evaluate(()=>{
    window.ticket=H.knowledgeAttachment.beginSend();
    H.knowledgeAttachment.finishSend(oldTicket,true);
  });
  await assert.rejects(page.evaluate(()=>H.knowledgeAttachment.libraryIdsForSend(oldTicket,H.current())),/会话已变更/);
  assert.deepEqual(await page.evaluate(()=>H.knowledgeAttachment.libraryIdsForSend(ticket,H.current())),['a']);
  await page.evaluate(()=>H.state.currentId='two');
  await assert.rejects(page.evaluate(()=>H.knowledgeAttachment.libraryIdsForSend(ticket,H.current())),/会话已变更/);
  await open();await apply();
  await page.evaluate(()=>H.knowledgeAttachment.finishSend(ticket,true));
  assert.deepEqual(await page.evaluate(()=>{
    const a=H.knowledgeAttachment,t=a.beginSend(),ids=a.libraryIdsForSend(t,H.current());
    a.finishSend(t,false);return ids;
  }),[]);
  await open();await button('恢复默认').click();
  assert.equal(await page.evaluate(()=>H.knowledgeAttachment.beginSend()),undefined);
  await page.evaluate(()=>H.state.currentId='one');
  assert.equal(await page.evaluate(()=>H.knowledgeAttachment.beginSend()),undefined);
});

test('SSE project changes, deletions and turn state invalidate open editors and prevent cross-scope sends',async t=>{
  const {page,dialog,option,open,apply,plus}=await setup(t);
  await open();await option('a').check();await apply();
  await open();assert.ok(await option('a').isChecked());
  // The host dispatches before updating its conversation map.
  await page.evaluate(()=>{
    const conversation={...H.current(),project:'moved'};
    dispatchEvent(new CustomEvent('harness:event',{detail:{type:'conversation',conversation}}));
    H.state.convs.set('one',conversation);
  });
  await dialog.waitFor({state:'hidden'});
  assert.equal(await page.evaluate(()=>H.knowledgeAttachment.beginSend()),undefined);
  await open();assert.equal(await option('a').isChecked(),false);
  await option('b').check();await apply();
  await page.evaluate(()=>{
    window.ticket=H.knowledgeAttachment.beginSend();
    dispatchEvent(new CustomEvent('harness:event',{detail:{type:'conversation_deleted',conversationId:'one'}}));
  });
  await assert.rejects(page.evaluate(()=>H.knowledgeAttachment.libraryIdsForSend(ticket,H.current())),/会话已变更/);
  await open();
  await page.evaluate(()=>{
    dispatchEvent(new CustomEvent('harness:event',{detail:{type:'turn'}}));
    H.current().lastStatus='running';
  });
  await dialog.waitFor({state:'hidden'});
  await plus.press('Enter');
  await page.locator('#composer-tools').waitFor();
  assert.equal(await page.getByRole('button',{name:title,exact:true}).count(),0);
  await page.evaluate(()=>{
    H.current().lastStatus='idle';H.current().origin='assistant:main';
    dispatchEvent(new CustomEvent('harness:event',{detail:{type:'conversation',conversation:H.current()}}));
  });
  assert.equal(await page.getByRole('button',{name:title,exact:true}).count(),0);
  assert.equal(await page.evaluate(()=>H.knowledgeAttachment.beginSend()),undefined);
});
