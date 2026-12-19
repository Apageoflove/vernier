// Verify operator settings and execution receipts in isolated Chromium with no external requests.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defaultSettings } from '../../src/chat/store.ts';
import { localChromium } from '../../src/workbench/preview-chromium.ts';
import { requirePlaywrightRoot } from './playwright-root.mjs';

/** Render the real shell while keeping all temporary state and requests in the fixture. */
async function openWorkbench(t) {
  const { chromium } = await import(pathToFileURL(join(requirePlaywrightRoot(), 'playwright/node_modules/playwright/index.mjs')));
  const browser = await chromium.launch({ executablePath: localChromium() });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 880, height: 720 } });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const active = {id: 'local', project: 'F:/fixture', title: '本地', origin: 'user', mode: 'chat', permission: 'ask'};
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.hostname !== '127.0.0.1') return route.abort();
    const path = url.pathname === '/' ? '/index.html' : url.pathname;
    if (path === '/api/chat/bootstrap') return route.fulfill({ json: { settings: defaultSettings(), conversations: [active] } });
    if (path === '/api/chat/conversations/local') return route.fulfill({ json: { conversation: active, turns: [] } });
    if (path === '/api/chat/events') return route.fulfill({ contentType: 'text/event-stream', body: '' });
    if (path.startsWith('/api/')) return route.fulfill({ status: 404, json: {} });
    return route.fulfill({ path: fileURLToPath(new URL('../../workbench' + path, import.meta.url)) });
  });
  await page.addInitScript(() => localStorage.setItem('zh.v2.current', 'local'));
  await page.goto('http://127.0.0.1/#key=fixture');
  await page.waitForFunction(() => window.H?.state?.currentId === 'local');
  return {page, errors, content: page.locator('.set-content')};
}

test('empty, failed and revoked hook settings keep controls visible and do not reveal error bodies', async t => {
  const {page, content, errors} = await openWorkbench(t);
  await page.evaluate(() => {
    window.mode = 'empty';
    H.api.skillSettings = async (op, body) => {
      if (op === 'hooks') {
        if (mode === 'broken') throw Error('PRIVATE-SCRIPT');
        if (mode === 'empty') return {};
        return {config:{hooks:{}},events:['Stop','PreToolUse'],recentRuns:[{command:'PRIVATE-COMMAND'}]};
      }
      if (op === 'hooks/inspect') {
        if (mode === 'revoked') throw Object.assign(Error('PRIVATE-PATH'), {status:403});
        if (body.conversationId !== 'local' || body.project !== 'F:/fixture') throw Error('bad binding');
        return {config:{hooks:{}},trusted:true,learningEnabled:false,verifyNotice:true, recentRuns:[
          {event:'Stop',decision:'error',command:'PRIVATE-ERROR'},
          {event:'ToolLoop',decision:'pause',ms:7,command:'PRIVATE-SCRIPT'}, {event:'unsafe',decision:'PRIVATE-SCRIPT'}]};
      }
      if (op === 'hooks/revoke') mode = 'revoked';
      if (op === 'hooks/save') window.savedHook = body;
      return {};
    };
    H.settings.open('hooks');
  });
  await content.getByText('内置保护',{exact:true}).waitFor();
  assert.match(await content.innerText(), /重新读取/);
  await page.evaluate(() => { window.mode = 'broken'; });
  await content.getByRole('button',{name:'重新读取'}).first().click();
  assert.doesNotMatch(await content.innerText(), /PRIVATE/);
  await page.evaluate(() => { window.mode = 'ok'; });
  await content.getByRole('button',{name:'重新读取'}).first().click();
  await content.getByText('用户钩子',{exact:true}).waitFor();
  const text = await content.innerText();
  assert.match(text,/完工声明/);
  assert.match(text,/工具循环.*暂停/s);
  assert.match(text,/完成前验证.*有验证提醒/s);
  assert.match(text,/脚本错误/);
  assert.match(text,/较早记录可能不全/);
  assert.match(text,/子代理停机补证/);
  assert.match(text,/学习反问.*已关闭/s);
  assert.doesNotMatch(text,/PRIVATE/);
  await content.getByRole('button',{name:'添加钩子组'}).click();
  await content.locator('.hook-row input[type=checkbox]').uncheck();
  await content.getByRole('button',{name:'信任并保存'}).click();
  assert.equal(await page.evaluate(() => window.savedHook.config.hooks.Stop[0].hooks[0].enabled), false);
  await content.getByRole('button',{name:'撤销信任'}).click();
  await content.getByText(/无权|权限已变更/).first().waitFor();
  assert.doesNotMatch(await content.innerText(), /PRIVATE|7 ms/);
  assert.deepEqual(errors, []);
});

test('an older failed hook request cannot overwrite a reopened tab or another section', async t => {
  const {page,content,errors} = await openWorkbench(t);
  await page.evaluate(() => {
    let first = true;
    H.api.skillSettings = async op => {
      if (first) {
        first = false;
        return new Promise((_resolve,reject) => { window.rejectHooks = () => reject(Error('stale')); });
      }
      if (op === 'hooks/inspect') return {config:{hooks:{}},trusted:false,recentRuns:[]};
      return {config:{hooks:{}},events:['Stop'],recentRuns:[]};
    };
    H.settings.open('hooks');
    H.settings.open('general');
    H.settings.open('hooks');
  });
  await content.getByText('用户钩子',{exact:true}).waitFor();
  await page.evaluate(() => window.rejectHooks());
  assert.match(await content.innerText(),/用户钩子/);
  assert.match(await content.innerText(),/无可核记录/);
  assert.doesNotMatch(await content.innerText(),/stale/);
  assert.deepEqual(errors,[]);
});

test('roles show model precedence and flag unavailable hard choices without claiming a fallback', async t => {
  const {page,content,errors} = await openWorkbench(t);
  await page.evaluate(() => {
    H.state.models = [{id:'available',label:'可用',source:'custom'}];
    H.state.settings.subagents.models = {fixed:'available',manual:'missing'};
    H.state.agents = ['fixed','manual','ordinary'].map(name => ({
      name, source:'user', enabledByDefault:true, tools:['read'], description:name,
      model:name === 'fixed' ? 'gone' : 'inherit',
    }));
    H.settings.open('agents');
  });
  const text = await content.innerText();
  assert.match(text,/选角色.*配模型.*角色固定.*手动配置.*父会话.*宿主默认/s);
  assert.match(text,/默认 8/);
  assert.match(text,/使用备用模型/);
  for (const source of ['role','settings']) {
    const row = content.locator('[data-model-source="' + source + '"]');
    assert.match(await row.innerText(), /当前目录未找到.*不会自动/s);
    assert.doesNotMatch(await row.innerText(), /覆盖生效|undefined/);
  }
  assert.equal(await content.locator('[data-model-source="role"] select').count(),0);
  assert.deepEqual(errors,[]);
});

test('supervision separates saved tier policy from drafts, mode and path grants', async t => {
  const {page,content,errors} = await openWorkbench(t);
  await page.evaluate(() => {
    H.api.supervisorPolicy = async body => ({revision:body ? 1 : 0,policy:body?.policy ?? {
      mode:'locked',modelAllowlist:['fixture'],tierModels:{T1:'fixture',T2:'inherit',T3:'inherit'},
      maxParallel:4,sessionTokenLimit:12345,childDurationMs:45000,costCeilingUSD:null,
    }});
    H.api.supervisorMode = async (_id,body) => ({enabled:body?.enabled ?? false});
    H.api.supervisorWriterGrant = async () => ({revision:'paths',paths:['src/a.ts']});
    H.settings.open('supervisor');
  });
  const text = await content.innerText();
  assert.match(text,/默认值，尚未保存 · 锁定.*白名单 1.*并行 4.*12345.*45 秒/s);
  assert.match(text,/T1 探索.*T2 写入.*T3 核验.*最多升一档.*备用模型/s);
  assert.match(text,/已授权 1 条路径/);
  assert.match(text,/当前为编程模式/);
  await content.locator('form').first().locator('select').first().selectOption('auto');
  assert.match(await content.innerText(),/默认值，尚未保存 · 锁定/);
  await content.getByRole('button',{name:'保存监督策略'}).click();
  assert.match(await content.innerText(),/已保存 · 自动/);
  await content.getByRole('button',{name:'切到总管模式'}).click();
  assert.match(await content.innerText(),/当前为总管模式/);
  assert.deepEqual(errors,[]);
});

test('bot setup separates channel availability, access lists and private Bunny scope', async t => {
  const {page,content,errors} = await openWorkbench(t);
  await page.evaluate(() => {
    H.api.bot = async () => ({settings:{enabled:true,access:'edit',channels:[
      {kind:'feishu',enabled:true,allowUsers:[]},{kind:'telegram',enabled:false,allowUsers:['private-id']},
    ]},status:{enabled:true,channels:[{kind:'feishu',state:'error',detail:'private-error'}]}});
    H.settings.open('bot');
  });
  await content.getByRole('switch',{name:'启用飞书'}).waitFor();
  const text = await content.innerText();
  assert.match(text,/飞书 · 出错/);
  assert.match(text,/私聊可修改.*群聊只读/s);
  assert.match(text,/飞书已启用.*名单为空.*不接收.*Telegram 已关闭/s);
  assert.match(text,/Bunny 空间.*已配对的私聊.*只读/s);
  assert.doesNotMatch(text,/private-error|private-id/);
  assert.deepEqual(errors,[]);
});

test('one line follows real approvals, steps, evidence and context without replacing the focused disclosure', async t => {
  const {page,errors} = await openWorkbench(t);
  await page.evaluate(() => {
    const startedAt = new Date().toISOString();
    window.task = {id:'flow',conversationId:'local',userText:'任务',startedAt,status:'running',blocks:[
      {kind:'todo',id:'plan',items:[{text:'先检查',status:'completed'},{text:'核对文件',status:'in_progress'}]},
      {kind:'tool',id:'read',name:'read',args:{path:'PRIVATE'},result:'PRIVATE',status:'running',startedAt},
      {kind:'approval',id:'approval',approvalId:'wait',toolName:'read',summary:'确认',decision:'pending'},
    ],usage:{contextTokens:321,contextWindow:null}};
    document.getElementById('chat').replaceChildren(H.renderTurn(task));
  });
  const flow = page.locator('#chat .operator-flow'), summary = flow.locator('summary');
  assert.equal(await flow.count(),1);
  assert.match(await summary.innerText(),/待审批 1.*核对文件.*1\/2.*上下文 321/);
  assert.doesNotMatch(await summary.innerText(),/%|null|PRIVATE/);
  await summary.press('Enter');
  await page.evaluate(() => {
    window.beforeFlow = document.activeElement;
    task.blocks[2].decision = 'allow';
    H.patchBlock(document.querySelector('#chat article'),task,task.blocks[2]);
    task.blocks.push({kind:'text',id:'stream',text:'流式内容'});
    H.patchBlock(document.querySelector('#chat article'),task,task.blocks[3],{streaming:true});
  });
  assert.equal(await page.evaluate(() => document.activeElement === beforeFlow),true);
  assert.doesNotMatch(await summary.innerText(),/待审批/);
  assert.match(await flow.innerText(),/read/);
  assert.doesNotMatch(await flow.innerText(),/PRIVATE/);
  await page.evaluate(() => {
    task.blocks[1].status = 'done';
    task.blocks[0].items[1].status = 'completed';
    task.status = 'done';
    task.endedAt = new Date().toISOString();
    task.verification = {state:'failed',checks:[]};
    task.usage = {...task.usage,contextWindow:4096,totalTokens:9876};
    document.querySelector('#chat article').replaceWith(H.renderTurn(task));
  });
  assert.match(await summary.innerText(),/验证失败.*上下文 321\/4096/);
  assert.equal(await flow.evaluate(el => el.open && el.firstElementChild === document.activeElement),true);
  await flow.evaluate(el => { el.style.inlineSize = '235px'; });
  assert.equal(await summary.evaluate(el => el.offsetHeight < 40 && el.parentElement.scrollWidth <= el.parentElement.clientWidth),true);
  assert.deepEqual(errors,[]);
});

test('why shows recorded expert dispatches, suggestions and holds only on local demand', async t => {
  const {page,errors} = await openWorkbench(t);
  await page.evaluate(() => {
    const conversationId = crypto.randomUUID(), turnId = crypto.randomUUID();
    H.state.currentId = conversationId;
    H.state.convs.set(conversationId,{id:conversationId,origin:'user',project:'F:/fixture'});
    const empty = {items:[]};
    window.whyReads = 0;
    H.api.why = async () => {
      window.whyReads++;
      return {schemaVersion:1,conversationId,turnId,launch:{sessionOrigin:'user'},usage:{steps:empty},
        result:{status:'done',provenance:{}},routes:empty,injections:empty,dispatches:empty,
        expertRoutes:{items:[
          {expert:'writer',reason:'dispatched',dispatched:true},
          {expert:'verify',mode:'shadow',reason:'mode-shadow',dispatched:false},
          {expert:'research',reason:'budget-blocked',dispatched:false,rejected:[{name:'alt',reason:'unknown-price'}]},
          {expert:null,reason:'simple-task',dispatched:false},
        ]}};
    };
    document.getElementById('chat').replaceChildren(H.renderTurn({id:turnId,conversationId,status:'done',blocks:[]}));
  });
  const why = page.locator('.turn-why');
  assert.equal(await page.evaluate(() => window.whyReads),0);
  await why.locator('summary').press('Enter');
  await why.locator('.turn-why-view').waitFor();
  const text = await why.innerText();
  assert.match(text,/已分派.*writer.*仅建议.*verify.*未分派.*research.*预算.*alt.*价格.*任务简单/s);
  assert.doesNotMatch(text,/已分派 · (verify|research)/);
  assert.deepEqual(errors,[]);
});
