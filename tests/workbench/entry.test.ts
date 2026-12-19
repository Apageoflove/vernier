/** Exercise the real loopback workbench with operator approval and a green baseline. */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { Requirement } from '../../src/chat/requirements-ledger.ts';
import { browserRuntime } from '../helpers/browser-runtime.ts';
import { tmpRoot, windowsOnly } from '../helpers/platform.ts';

const { chromium, executablePath }: { chromium: typeof import('playwright').chromium; executablePath?: string } = windowsOnly
  ? { chromium: undefined as never, executablePath: undefined }
  : await browserRuntime();

/** Wait for a workbench started by this test without publishing its operator capability. */
async function launch(runtime: string, mode: 'classic' | 'chat', desktopUpdateKey?: string) {
  const catalog = createServer((_req, res) => {
    res.writeHead(200, {'content-type':'application/json'});
    res.end('{"data":[]}');
  });
  await new Promise<void>(resolve => catalog.listen(0, '127.0.0.1', resolve));
  const gateway = `http://127.0.0.1:${(catalog.address() as AddressInfo).port}`;
  const entry = mode === 'classic' ? 'tests/fixtures/classic-workbench.ts' : 'src/cli.ts';
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', entry, '--runtime', runtime, 'workbench'], {
    cwd: new URL('../../', import.meta.url),
    env: {...process.env, HARNESS_DATA_ROOT:dirname(runtime), HARNESS_DESKTOP:'0', HARNESS_PORT:'0', HARNESS_MAGPIE_URL:gateway, HARNESS_DESKTOP_UPDATE_KEY:desktopUpdateKey}, windowsHide: true, stdio: ['ignore','pipe','ignore'],
  });
  child.once('close', () => { catalog.closeAllConnections(); catalog.close(); });
  try {
    const url = await new Promise<URL>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('workbench startup timed out')), 35_000);
      let output = '';
      child.stdout.on('data', (bytes) => {
        output += bytes;
        const match = output.match(/http:\/\/127\.0\.0\.1:\d+\/[^\s]*#key=[\w-]+/);
        if (match) { clearTimeout(timeout); resolve(new URL(match[0])); }
      });
      child.once('exit', () => { clearTimeout(timeout); reject(new Error('workbench exited before startup')); });
      child.once('error', (error) => { clearTimeout(timeout); reject(error); });
    });
    const key = new URLSearchParams(url.hash.slice(1)).get('key');
    const headers = { authorization: `Bearer ${key}`, origin: url.origin, 'content-type': 'application/json' };
    const request = (path: string, body?: object) => fetch(url.origin + path, { method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined });
    const classic = new URL(`/classic/${url.hash}`, url.origin).href;
    return { url, classic, headers, request, stop: async () => { const ended = once(child, 'exit'); child.kill(); await ended; } };
  } catch (error) { child.kill(); throw error; }
}

test('desktop update reservation permits an open chat event stream and blocks new writes', { timeout: 45_000 }, async () => {
  const base = mkdtempSync(`${tmpRoot}/harness-board-update-`);
  const key = 'desktop-update-fixture-key';
  const board = await launch(join(base, 'runtime'), 'chat', key);
  const stream = new AbortController();
  const update = (method: 'POST' | 'DELETE') => fetch(board.url.origin + '/api/desktop-update', {
    method, headers: { 'x-trutina-update': key }, signal: AbortSignal.timeout(5000),
  });
  try {
    const events = await fetch(board.url.origin + '/api/chat/events', {
      method: 'POST', headers: board.headers, body: '{"since":0}', signal: stream.signal,
    });
    assert.equal(events.status, 200);
    assert.match(events.headers.get('content-type') ?? '', /text\/event-stream/);
    assert.equal((await update('POST')).status, 200);
    assert.equal((await board.request('/api/tasks', {})).status, 409);
    assert.equal((await update('DELETE')).status, 200);
    assert.notEqual((await board.request('/api/tasks', {})).status, 409);
  } finally {
    stream.abort();
    await board.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('workbench binds authorization to a local session and approves only the displayed plan', async () => {
  const base = mkdtempSync(`${tmpRoot}/harness-board-`);
  const runtime = join(base, 'runtime');
  const project = join(base, 'project');
  mkdirSync(project);
  writeFileSync(join(project, 'value.mjs'), 'export const value=1;');
  writeFileSync(join(project, 'value.test.mjs'), "import { test } from 'node:test'; import assert from 'node:assert/strict'; import { value } from './value.mjs'; test('value',()=>assert.equal(value,1));");
  const board = await launch(runtime, 'classic');
  let id: string;
  try {
    assert.ok((await fetch(board.url.origin + '/api/tasks')).status >= 400);
    const foreign = await fetch(board.url.origin + '/api/tasks', { method: 'POST', headers: { ...board.headers, origin: 'http://example.invalid' }, body: '{}' });
    assert.ok(foreign.status >= 400);
    const resp = await board.request('/api/tasks', { project, prompt: '核对示例', kind: 'large', files: ['value.mjs'], cases: ['value.test.mjs'], modelId:'opendesign/deepseek-v4.1-flash' });
    assert.ok(resp.ok, await resp.clone().text());
    const plan = await resp.json(); id = plan.id;
    assert.equal(plan.stage, 'planned');
    assert.match(plan.spec, /value\.test\.mjs/);
    assert.match(plan.specHash, /^[a-f0-9]{64}$/);
    assert.ok(!(await board.request(`/api/tasks/${id}/verify`, {})).ok);
    assert.ok(!(await board.request(`/api/tasks/${id}/approve`, { specHash: '0'.repeat(64) })).ok);
    assert.equal((await (await board.request(`/api/tasks/${id}`)).json()).stage, 'planned');
    assert.ok((await board.request(`/api/tasks/${id}/approve`, { specHash: plan.specHash })).ok);
    let state;
    for (let n=0; n<50; n++) {
      state = await (await board.request(`/api/tasks/${id}`)).json();
      if (state.stage !== 'running') break;
      await new Promise(resolve => setTimeout(resolve, 60));
    }
    assert.equal(state.stage, 'attention');
    assert.ok(!(await board.request(`/api/tasks/${id}/approve`, { specHash: plan.specHash })).ok);
  } finally { await board.stop(); }
  const reopened = await launch(runtime, 'classic');
  try {
    const list = await (await reopened.request('/api/tasks')).json();
    assert.ok(list.tasks.some((task: {id:string}) => task.id === id));
  } finally { await reopened.stop(); }
});

test('in Chromium the operator can choose a project, create read or edit tasks, and dismiss approval', { timeout: 60_000, skip: windowsOnly }, async () => {
  const base = mkdtempSync(`${tmpRoot}/harness-board-ui-`);
  const project = join(base, '项目');
  mkdirSync(project);
  writeFileSync(join(project, 'value.mjs'), 'export const value = 1;');
  writeFileSync(join(project, 'value.test.mjs'), "import {test} from 'node:test'; test('existing baseline',()=>{});");
  const board = await launch(join(base, 'runtime'), 'classic');
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage({viewport:{width:1280,height:860}});
    page.setDefaultTimeout(3000);
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(board.classic);
    await page.waitForFunction(() => location.hash === '' && document.querySelector('#connection-status')?.textContent === '已连接');
    const capture = async (name: string) => {
      const directory = process.env.HARNESS_CLASSIC_SELECT_SHOTS;
      if (directory) {
        mkdirSync(directory, { recursive: true });
        await page.screenshot({ path: join(directory, `${name}.png`), animations: 'disabled' });
      }
    };
    await page.locator('#project-input').fill(base);
    await page.locator('#folder-picker').click();
    await page.getByRole('button',{name:'项目',exact:true}).click();
    await page.getByRole('button',{name:'使用当前目录'}).click();
    assert.equal((await page.locator('#project-input').inputValue()).toLowerCase(), project.toLowerCase());
    await page.locator('#project-input').fill('');
    await page.getByRole('combobox', { name: '最近项目' }).click();
    await capture('01-project');
    await page.getByRole('option', { name: project, exact: true }).click();
    assert.equal((await page.locator('#project-input').inputValue()).toLowerCase(), project.toLowerCase());
    await page.locator('#prompt-input').fill('读取项目概况');
    await page.locator('#kind-input').selectOption('read');
    await page.getByRole('combobox', { name: '使用模型' }).click();
    await capture('02-model');
    await page.getByRole('option', { name: /OD\/DeepSeek v4.1 Flash/ }).click();
    assert.equal(await page.locator('#model-input').inputValue(), 'opendesign/deepseek-v4.1-flash');
    await page.locator('#create-task-button').click();
    await page.locator('#run-button:enabled').waitFor();
    await page.reload();
    await page.locator('#run-button:enabled').waitFor();
    await page.locator('#new-task-button').click();
    await page.locator('#project-input').fill(project);
    const kind = page.getByRole('combobox', { name: '任务类型' });
    await kind.click();
    await capture('03-kind');
    await page.getByRole('option', { name: '修改实现' }).click();
    assert.equal(await page.locator('#kind-input').inputValue(), 'large');
    await page.setViewportSize({ width: 390, height: 844 });
    await kind.waitFor({ state: 'hidden' });
    await page.locator('#configure-task').click();
    await kind.click();
    const option = page.getByRole('option', { name: '修改实现' });
    await option.click({ trial: true });
    assert.ok(await option.evaluate(row => {
      const rect = row.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight;
    }));
    await capture('04-kind-mobile');
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.locator('#prompt-input').fill('核对项目中的示例行为');
    await page.locator('#files-input').fill('value.mjs');
    await page.locator('#cases-input').fill('value.test.mjs');
    await page.locator('#create-task-button').click();
    await page.locator('#approve-button').click();
    assert.match(await page.locator('#approval-spec').innerText(), /value\.test\.mjs/);
    await page.keyboard.press('Escape');
    await page.locator('#approval-dialog').waitFor({state:'hidden'});
    await page.locator('#approve-button:enabled').waitFor();
    await page.setViewportSize({width:390,height:844});
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await board.stop(); }
});

test('the file panel keeps an expanded folder across refresh and opens previews without leaving the conversation', {timeout:60_000,skip:windowsOnly},async()=>{
  const base=mkdtempSync(`${tmpRoot}/harness-explorer-ui-`);
  const project=join(base,'project');mkdirSync(join(project,'src'),{recursive:true});
  writeFileSync(join(project,'src','你好.txt'),'第一版内容');
  const makePdf="from PIL import Image; import sys; a=Image.new('RGB',(42,31),'red'); b=Image.new('RGB',(25,50),'blue'); a.save(sys.argv[1],save_all=True,append_images=[b])";
  execFileSync('E:/Must_System/Anaconda/python.exe',['-I','-B','-c',makePdf,join(project,'两页.pdf')],{windowsHide:true,timeout:6000});
  const board=await launch(join(base,'runtime'), 'classic');
  const browser=await chromium.launch({ executablePath });
  try{
    const page=await browser.newPage({viewport:{width:1280,height:850}});page.setDefaultTimeout(3000);
    await page.goto(board.classic);
    await page.locator('#project-input').fill(project);
    await page.locator('[data-explorer-tab=files]').click();
    await page.locator('#file-tree summary').filter({hasText:'src'}).click();
    await page.getByRole('button',{name:'你好.txt',exact:true}).click();await page.getByText('第一版内容',{exact:true}).waitFor();
    await page.getByRole('button',{name:'放大查看'}).click();await page.locator('#preview-dialog[open]').waitFor();
    await page.keyboard.press('Escape');await page.locator('#preview-dialog').waitFor({state:'hidden'});
    writeFileSync(join(project,'src','新文件.txt'),'另一份文件');await page.locator('#refresh-files').click();
    await page.getByRole('button',{name:'新文件.txt'}).waitFor();await page.getByText('第一版内容',{exact:true}).waitFor();
    await page.getByRole('button',{name:'两页.pdf',exact:true}).click();
    await page.waitForFunction(()=>{const img=document.querySelector<HTMLImageElement>('.preview-body img');return img&&img.naturalWidth>img.naturalHeight;});
    await page.getByRole('button',{name:'下一页'}).click();
    await page.waitForFunction(()=>{const img=document.querySelector<HTMLImageElement>('.preview-body img');return img&&img.naturalHeight>img.naturalWidth&&img.currentSrc.startsWith('blob:');});
    assert.equal(await page.getByRole('button',{name:'下一页'}).isDisabled(),true);
    await page.locator('[data-explorer-tab=changes]').click();await page.locator('#git-button').click();
    await page.getByText('此目录不属于 Git 仓库。').waitFor();
  }finally{await browser.close();await board.stop();}
});

test('live summaries, answers and tools remain distinct and manual folds survive updates and reload', {timeout:60_000,skip:windowsOnly}, async()=>{
  const runtime=join(mkdtempSync(`${tmpRoot}/harness-panel-ui-`), 'runtime');
  const board=await launch(runtime, 'classic');
  const browser=await chromium.launch({ executablePath });
  try {
    const page=await browser.newPage({viewport:{width:1280,height:850}});
    page.setDefaultTimeout(3500);
    const turn={id:'turn-one',role:'lead',modelId:'fixture',question:'',startedAt:new Date().toISOString(),endedAt:null as string|null,status:'active',answer:'',items:[
      {id:'s1',kind:'summary',status:'active',text:'核对用例'}, {id:'t1',kind:'tool',status:'active',text:'读取文件 · x.ts'}, {id:'a1',kind:'answer',status:'active',text:'答复开头'},
    ]};
    const detail={id:'visible',kind:'read',stage:'running',activeRun:{id:'live-1',stopping:false,committing:false},project:'E:/demo',files:[],cases:[],prompt:'核对测试',steps:[],processTurns:[turn],started:true,output:'',receipt:null};
    await page.route('**/api/tasks',route=>route.fulfill({json:{tasks:[detail]}}));
    await page.route('**/api/tasks/visible',route=>route.fulfill({json:detail}));
    await page.route('**/api/tasks/visible/cancel',async route=>{
      assert.deepEqual(route.request().postDataJSON(),{runId:'live-1'});
      detail.activeRun.stopping=true;await route.fulfill({json:detail});
    });
    await page.goto(board.classic);
    await page.locator('#task-list button').click();
    const box=page.locator('.turn-process');
    await page.getByText('核对用例',{exact:true}).waitFor();
    assert.equal(await box.getAttribute('open'),'');
    await box.locator('summary').click();
    turn.items[2].text='答复正在更新';
    await page.getByText('答复正在更新',{exact:true}).waitFor();
    assert.equal(await box.getAttribute('open'),null);
    await page.getByRole('button',{name:'停止本轮'}).click();
    await page.locator('#cancel-run:disabled').waitFor();
    assert.match(await page.locator('#followup-hint').innerText(),/收尾/);
    await box.locator('summary').focus();await page.keyboard.press('Enter');
    detail.stage='review';turn.status='done';turn.answer='**最终答复**\n\n```js\nconst x = "<img>";\n```';turn.endedAt=new Date().toISOString();
    await page.locator('.answer-body strong').filter({hasText:'最终答复'}).waitFor();
    assert.equal(await page.locator('.answer-body pre code').innerText(),'const x = "<img>";');
    assert.equal(await page.locator('.answer-body img').count(),0);
    assert.equal(await box.getAttribute('open'),'');
    await page.reload();await page.getByText('核对用例',{exact:true}).waitFor();
    await page.locator('#inspector-toggle').click();assert.equal(await page.locator('.inspector').isVisible(),false);
    await page.locator('#sidebar-toggle').click();assert.equal(await page.locator('.history-rail').isVisible(),false);
  } finally {await browser.close();await board.stop();}
});

test('chat message controls and the requirement chip operate in Chromium', { timeout: 30000, skip: windowsOnly }, async () => {
  const base = mkdtempSync(`${tmpRoot}/ledger-ui-`);
  const runtime = join(base,'runtime');
  const board = await launch(runtime, 'chat');
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const response = await board.request('/api/chat/conversations',{project:base});
    const payload = await response.json(); const id = (payload.conversation ?? payload).id;
    const {openChatStore} = await import('../../src/chat/store.ts');
    const store = openChatStore(runtime);
    try { store.saveTurn({id:'ui-turn',conversationId:id,userText:'copy this text',attachments:[],modelId:null,status:'error',blocks:[],usage:null,startedAt:new Date().toISOString(),endedAt:new Date().toISOString(),undone:false}); }
    finally { store.db.close(); }
    const context = await browser.newContext({permissions:['clipboard-read','clipboard-write']});
    const page = await context.newPage();
    await page.addInitScript((id: string) => localStorage.setItem('zh.v2.current',id),id);
    await page.goto(board.url.href);
    await page.getByRole('button',{name:'复制消息',exact:true}).click();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()),'copy this text');
    for (const label of ['编辑并重发','重发消息','撤回','复制回答','重新生成','继续']) assert.ok(await page.getByRole('button',{name:label,exact:true}).isVisible(),label);
    await page.getByRole('button',{name:'编辑并重发',exact:true}).click();
    assert.equal(await page.getByRole('textbox',{name:'编辑消息'}).inputValue(),'copy this text');
    await page.getByRole('button',{name:'取消',exact:true}).click();
    await page.getByRole('button',{name:'需求清单',exact:true}).click();
    await page.getByRole('textbox',{name:'添加需求'}).fill('Manual requirement');
    await page.getByRole('button',{name:'添加',exact:true}).click();
    await page.getByText('编辑需求', { exact: true }).click();
    const field = page.getByRole('textbox',{name:'需求文本'}); await field.waitFor();
    assert.equal(await field.inputValue(),'Manual requirement');
    await page.getByRole('textbox',{name:'证据'}).fill('test fixture:1');
    await page.locator('select[aria-label="需求状态"]').selectOption('done');
    await page.getByRole('button',{name:'保存',exact:true}).click();
    await page.getByRole('heading',{name:'需求 1/1'}).waitFor();
    const {items}: { items: Pick<Requirement, 'status' | 'evidence'>[] } = await (await board.request(`/api/chat/conversations/${id}/ledger`)).json();
    assert.deepEqual(items.map(i=>[i.status,i.evidence]),[['done','test fixture:1']]);
  } finally { await browser.close(); await board.stop(); }
});
test('V3/T1: reading position during streamed output and Chinese composition in the chat textarea', { timeout: 40_000, skip: windowsOnly }, async t => {
  const base = mkdtempSync(join(tmpRoot, 'stream-reading-'));
  const board = await launch(join(base, 'runtime'), 'chat');
  const browser = await chromium.launch({ executablePath });
  try {
    const response = await board.request('/api/chat/conversations', { project: base, modelId: 'auto/deepseek-v4.1-flash' });
    assert.ok(response.ok, await response.clone().text());
    const { id } = await response.json();
    assert.ok(id);
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    // Substitute only the incoming event stream. Exercise the real SSE decoder, scheduler and renderer.
    await page.addInitScript((id: string) => {
      localStorage.setItem('zh.v2.current', id);
      const fetchNormally = window.fetch.bind(window);
      window.fetch = (url, init) => {
        if (url !== '/api/chat/events') return fetchNormally(url, init);
        return Promise.resolve(new Response(new ReadableStream({ start(controller) {
          document.addEventListener('fixture-sse', e => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify((e as CustomEvent).detail)}\n\n`)));
        } }), { headers: { 'Content-Type': 'text/event-stream' } }));
      };
    }, id);
    const sent: string[] = [];
    await page.route('**/api/chat/conversations/*/send', route => {
      sent.push(route.request().postDataJSON().text);
      return route.fulfill({ json: {} });
    });
    await page.goto(board.url.href);
    await page.waitForFunction(() => document.querySelector('#conn.open') && document.activeElement?.id === 'input');
    const input = page.locator('#input');
    const cdp = await page.context().newCDPSession(page);
    await input.fill('候选：');
    await input.evaluate(el => {
      const enter = (keyCode: number, isComposing = false) => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode, isComposing, bubbles: true, cancelable: true }));
      enter(229); // Outside composition, the legacy Windows signal alone must suffice.
      for (const type of ['compositionstart', 'compositionupdate', 'compositionend']) {
        el.addEventListener(type, () => {
          el.dataset.imeTrace = (el.dataset.imeTrace || '') + type + ' ';
          if (type === 'compositionupdate') { enter(13, true); enter(13); }
          if (type === 'compositionend') enter(13); // Already unflagged on some IMEs.
        });
      }
    });
    await cdp.send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 });
    await cdp.send('Input.imeSetComposition', { text: '中文', selectionStart: 2, selectionEnd: 2 });
    await cdp.send('Input.insertText', { text: '中文' });
    assert.match(await input.getAttribute('data-ime-trace') || '', /compositionstart .*compositionupdate .*compositionend /);
    assert.equal(await input.inputValue(), '候选：中文');
    await page.waitForTimeout(80); // Beyond the documented 30 ms post-composition guard.
    assert.deepEqual(sent, []);
    const normalSend = page.waitForResponse(r => r.url().endsWith('/send'));
    await input.press('Enter'); await normalSend;
    assert.deepEqual(sent, ['候选：中文']);
    t.diagnostic('IME: browser compositionstart/update/end, Enter and 229 sent 0 requests; ordinary Enter sent the committed text exactly once.');

    const emit = (event: object) => page.evaluate(event => { document.dispatchEvent(new CustomEvent('fixture-sse', { detail: event })); }, event);
    const text = Array.from({ length: 72 }, (_, i) => `阅读段落 ${i + 1}`).join('\n\n');
    const stream = { conversationId: id, turnId: 'stream', blockId: 'answer' };
    await emit({ type: 'turn', turn: { id: 'stream', conversationId: id, userText: '流式阅读回归', status: 'running', blocks: [], startedAt: new Date().toISOString() } });
    await emit({ type: 'delta', ...stream, delta: text });
    await page.getByText('阅读段落 72', { exact: true }).waitFor();
    const scroller = page.locator('#chat-scroll');
    const snapshot = () => scroller.evaluate(el => {
      const viewport = el.getBoundingClientRect();
      const p = [...el.querySelectorAll('.md p')].find(p => p.getBoundingClientRect().top >= viewport.top && p.getBoundingClientRect().bottom <= viewport.bottom);
      return { top: el.scrollTop, gap: el.scrollHeight - el.clientHeight - el.scrollTop, paragraph: p?.textContent, y: p?.getBoundingClientRect().top };
    });
    const settle = () => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const append = async (i: number) => {
      const marker = `新增段落 ${i}`;
      await emit({ type: 'delta', ...stream, delta: '\n\n' + marker });
      await page.getByText(marker, { exact: true }).waitFor(); await settle();
    };
    await settle(); assert.ok((await snapshot()).gap <= 1);
    await scroller.hover();
    for (const [i, distance] of [32, 360].entries()) {
      await page.mouse.wheel(0, -distance);
      await settle();
      const before = await snapshot();
      assert.ok(before.paragraph && before.gap >= distance - 1, JSON.stringify(before));
      for (let n = 0; n < 3; n++) {
        await append(i * 3 + n);
        const after = await snapshot();
        assert.deepEqual([after.top, after.paragraph], [before.top, before.paragraph]);
        assert.ok(before.y !== undefined && after.y !== undefined && Math.abs(after.y - before.y) <= 1,
          `reader moved: ${JSON.stringify({ before, after })}`);
      }
      t.diagnostic(`After wheel -${distance}, 3 streamed paints kept ${JSON.stringify(before)}.`);
    }
    await page.locator('#to-bottom').click();
    await append(6); assert.ok((await snapshot()).gap <= 1);
    await scroller.hover(); await page.mouse.wheel(0, -160); await settle();
    await page.mouse.wheel(0, 10000); await settle();
    await append(7); assert.ok((await snapshot()).gap <= 1);
    t.diagnostic('Both the return button and scrolling back to the bottom resumed following on the next delta.');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await board.stop(); }
});

test('我的执衡 uses the actual six insight routes and can return to chat and automation', { timeout: 40000, skip: windowsOnly }, async t => {
  const base = mkdtempSync(join(tmpRoot, 'insights-ui-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const board = await launch(join(base, 'runtime'), 'chat');
  const browser = await chromium.launch({ executablePath });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(board.url.href);
    const cases = [['health', '体检'], ['cost', '成本日报'], ['skills', '技能使用率'], ['retro', '失败复盘'], ['profile', '关于我'], ['rules', '规则单源']];
    for (const [id, label] of cases) {
      const selector = id === 'health' ? '#btn-insights' : `#insights-tab-${id}`;
      const [response] = await Promise.all([
        page.waitForResponse(response => new URL(response.url()).pathname === `/api/chat/insights/${id}`, { timeout: 10000 }),
        page.locator(selector).click({ timeout: 5000 }),
      ]).catch(async error => { throw new Error(`${label}: ${error.message} ${await page.locator('#insights-view').innerText()} ${errors.join(' | ')}`); });
      if (!response.ok()) throw new Error(`${label} route ${response.status()}: ${await response.text()}`);
      assert.ok(await page.locator(`#insights-panel-${id}`).isVisible(), label);
    }
    const seed = await board.request('/api/chat/insights/profile/change', { target: 'user', change: { kind: 'add', text: '给出可验证依据。' } });
    assert.ok(seed.ok, await seed.text());
    const { promise: refreshStarted, resolve: markRefreshStarted } = Promise.withResolvers<void>();
    const { promise: refreshReleased, resolve: releaseRefresh } = Promise.withResolvers<void>();
    await page.route('**/api/chat/insights/profile', async route => {
      markRefreshStarted();
      await refreshReleased;
      await route.continue();
    }, { times: 1 });
    await page.locator('#insights-tab-profile').click();
    await refreshStarted;
    const profile = page.locator('#insights-panel-profile');
    const draft = profile.getByRole('textbox', { name: '新增个人偏好' });
    try { await draft.fill('先核对变更和测试结果。'); }
    finally { releaseRefresh(); }
    await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('[aria-label="个人偏好第 1 条"]')?.value === '给出可验证依据。');
    assert.equal(await draft.inputValue(), '先核对变更和测试结果。');
    const preference = page.waitForResponse(response => new URL(response.url()).pathname === '/api/chat/insights/profile/change');
    await profile.getByRole('button', { name: '新增', exact: true }).first().click();
    const changed = await preference;
    assert.ok(changed.ok(), `Profile write ${changed.status()}: ${await changed.text()}`);
    await page.waitForFunction(() => Array.from(document.querySelectorAll<HTMLTextAreaElement>('#insights-panel-profile textarea')).some(input => input.value === '先核对变更和测试结果。' && input.getAttribute('aria-label')?.startsWith('个人偏好第')));
    assert.equal(await draft.inputValue(), '');
    await page.locator('#insights-tab-rules').click();
    await page.getByRole('textbox', { name: '新规则', exact: true }).fill('记录检查结果');
    const saved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/chat/insights/rules/save');
    await page.locator('#insights-panel-rules').getByRole('button', { name: '新增', exact: true }).click();
    assert.ok((await saved).ok());
    await page.getByRole('textbox', { name: '规则正文' }).waitFor();
    await page.locator('#btn-control-center').click();
    assert.ok(await page.locator('#automation-view').isVisible());
    assert.equal(await page.locator('#insights-view').isVisible(), false);
    await page.getByRole('button', { name: /^规则编辑器/ }).click();
    const editor = page.locator('#automation-rules');
    const tier = editor.getByRole('combobox', { name: '目标档位' });
    await tier.waitFor();
    assert.equal(await editor.getByRole('combobox', { name: '选择规则' }).count(), 0);
    await tier.focus();
    await page.keyboard.press('ArrowDown');
    const list = page.getByRole('listbox', { name: '目标档位' });
    await list.waitFor();
    assert.equal(await list.getByRole('option', { name: 'T1' }).getAttribute('aria-selected'), 'true');
    const shots = process.env.HARNESS_WORKBENCH_SHOTS;
    if (shots) {
      mkdirSync(shots, { recursive: true });
      await page.screenshot({ path: join(shots, 'automation-menu.png'), animations: 'disabled' });
    }
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await list.waitFor({ state: 'hidden' });
    assert.equal(await editor.locator('select[aria-label="目标档位"]').inputValue(), 'T2');
    await page.setViewportSize({ width: 390, height: 844 });
    await tier.click();
    const option = list.getByRole('option', { name: 'T3' });
    await option.click({ trial: true });
    assert.ok(await list.evaluate(element => {
      const rect = element.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight;
    }));
    await page.keyboard.press('Escape');
    await list.waitFor({ state: 'hidden' });
    assert.equal(await tier.evaluate(element => element === document.activeElement), true);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
    await page.locator('html[data-theme="dark"]').waitFor({ state: 'attached' });
    await tier.click();
    await list.waitFor();
    assert.equal(await list.evaluate(node => getComputedStyle(node).colorScheme), 'dark');
    if (shots) await page.screenshot({ path: join(shots, 'automation-menu-dark.png'), animations: 'disabled' });
    await page.keyboard.press('Escape');
    await page.locator('#btn-plugins').click();
    await page.getByRole('combobox', { name: '插件分类' }).click();
    await page.getByRole('listbox', { name: '插件分类' }).waitFor();
    if (shots) await page.screenshot({ path: join(shots, 'market-dark.png'), animations: 'disabled' });
    await page.keyboard.press('Escape');
    await page.locator('#btn-settings').click();
    const settings = page.getByRole('dialog', { name: '设置' });
    await settings.waitFor();
    if (shots) await page.screenshot({ path: join(shots, 'settings-dark.png'), animations: 'disabled' });
    await page.keyboard.press('Escape');
    await settings.waitFor({ state: 'hidden' });
    await page.locator('#chat-tab').click();
    assert.ok(await page.locator('#chat-view').isVisible());
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await board.stop(); }
});
