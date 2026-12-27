/** Assistant mode in the workbench: pure list rules from assistant.js, and the mode switch in Chromium against the mock backend. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { browserRuntime } from '../helpers/browser-runtime.ts';
import { windowsOnly } from '../helpers/platform.ts';

const source = readFileSync(new URL('../../workbench/assistant.js', import.meta.url), 'utf8');
const window: { H?: { assistantLogic?: any } } = {};
new Function('window', source)(window);
const A = window.H!.assistantLogic;

test('review findings need attention even when the agent finished normally',()=>{
  assert.ok(A.attention({kind:'subagent',status:'completed',verdict:'ISSUES'}));
  assert.ok(A.attention({kind:'subagent',status:'killed'}));
  assert.ok(A.attention({kind:'approval',decision:'pending'}));
  assert.ok(!A.attention({kind:'subagent',status:'completed',verdict:'PASS'}));
  assert.ok(!A.attention({kind:'approval',decision:'allow'}));
});

const c = (id: string, origin: string, extra: Record<string, unknown> = {}) => ({ id, origin, title: id, updatedAt: '2026-05-14T00:00:00Z', archived: false, ...extra });

test('assistant list: in-app chats, digest and IM channels are grouped; coding and cron chats stay in coding mode', () => {
  const convs = [c('u', 'user'), c('cron', 'cron:j'), c('a', 'assistant:app'), c('d', 'assistant:digest'), c('t', 'bot:telegram:1'), c('f', 'bot:feishu:x'), c('old', 'assistant:app', { archived: true })];
  assert.deepEqual(A.groups(convs).map((g: any) => [g.label, g.items.map((x: any) => x.id)]), [['助手对话', ['a']], ['每日简报', ['d']], ['消息渠道', ['t', 'f']]]);
  assert.deepEqual(convs.filter((x) => !A.isAssistant(x)).map((x) => x.id), ['u', 'cron']);
  assert.equal(A.channel(c('t', 'bot:telegram:1')), 'Telegram');
  assert.match(A.lockedReason(c('f', 'bot:feishu:x')), /飞书里继续回复/);
  assert.equal(A.lockedReason(c('a', 'assistant:app')), '');
});

test('memory updates and handoff drafts are read from finished tool blocks only', () => {
  const turn = { blocks: [
    { kind: 'tool', name: 'memory', status: 'done', args: { target: 'user', action: 'add', text: '偏好结论先行' } },
    { kind: 'tool', name: 'memory', status: 'done', result: '已存在相同建议。' },
    { kind: 'tool', name: 'memory', status: 'done', result: '记忆建议待审批。', args: {target:'user', action:'replace', text:'新偏好'} },
    { kind: 'tool', name: 'memory', status: 'error', args: { target: 'memory', action: 'add', text: '失败的写入' } },
    { kind: 'tool', id: 'h1', name: 'open_in_coding', status: 'done', args: { prompt: '补测试', project: 'E:/p' } },
  ] };
  assert.deepEqual(A.memoryUpdates(turn), [{ target: 'user', action: 'add', text: '偏好结论先行' }, {target:'user',action:'replace',text:'新偏好',pending:true}]);
  assert.deepEqual(A.handoffs(turn), [{ id: 'h1', prompt: '补测试', project: 'E:/p', conversationId: '' }]);
});

const { chromium, executablePath }: { chromium: typeof import('playwright').chromium; executablePath?: string } = windowsOnly
  ? { chromium: undefined as never, executablePath: undefined }
  : await browserRuntime();

const mockServerEntry = '../chat/ui-mock-server.mjs';
type MockServerModule = {
  KEY: string;
  startMockServer(options?: { port?: number; speed?: number }): Promise<{
    url: string;
    state: { calls: Array<{ method: string; path: string; body: { text?: string } }> };
    close(): Promise<void>;
  }>;
};

/** Load the current Svelte source with the real mock server, even during a bundle rebuild. */
async function openWorkbench(page: import('playwright').Page, url: string) {
  const fixture = './next-composer-fixture.mjs';
  const { compileEntry } = await import(fixture);
  const source = readFileSync(new URL('../../presentation/workspace.ts', import.meta.url), 'utf8');
  // CSS is served by the workbench, while compileEntry produces a single JS file in memory.
  const code = await compileEntry(source.replace(/import ['"]\.\/workspace\.css['"];?/, ''));
  const origin = new URL(url).origin;
  await page.route('**/*', route => {
    const request = new URL(route.request().url());
    if (request.origin !== origin) return route.abort();
    if (request.pathname === '/workspace.js') return route.fulfill({ contentType: 'text/javascript', body: code });
    return route.fallback();
  });
  await page.goto(url);
}

test('assistant snapshots reuse the article and keep one memory, handoff and confirmed watch', { timeout: 25_000 }, async t => {
  const { startMockServer, KEY }: MockServerModule = await import(mockServerEntry);
  const server = await startMockServer({ speed: 0.01 });
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4500);
  const attempts: unknown[] = [];
  await page.route('**/api/chat/assistant/watch/confirm', route => {
    attempts.push(route.request().postDataJSON());
    return attempts.length === 1 ? route.fulfill({ status: 409, json: { error: '请重试' } })
      : route.fulfill({ json: { nextRunAt: '2026-05-14T08:00:00Z', timeZone: 'UTC' } });
  });
  await openWorkbench(page, `${server.url}/#key=${KEY}`);
  await page.click('#mode-switch [data-mode=assistant]');
    await page.click('#bot-expand');
  await page.locator('.assistant-empty .suggest-item').first().click();
  assert.equal(await page.inputValue('#input'), '我今天在编程这边做了什么？还有什么没做完？');
  await page.click('#conv-list .conv[data-id=a1]');
  await page.waitForSelector('.mem-line');
  await page.click('.mem-line summary');
  // Replay the very same snapshot and then a changed copy without touching the surrounding list.
  const replay = (state: 'running' | 'hidden' | 'done' | 'mirror') => page.evaluate(state => {
    const host = (globalThis as typeof globalThis & { H: {
      state: { turns: {id: string; blocks: unknown[]}[]; convs: Map<string, {origin: string}> };
      renderTurn(turn: unknown): HTMLElement;
    }}).H;
    const turn = host.state.turns[0];
    const before = document.querySelector('[data-turn-id="' + turn.id + '"]');
    const watch = { id: 'w', kind: 'tool', status: 'done', name: 'propose_watch', args: { prompt: '查看公开版本' }, result: '待确认' };
    host.state.convs.get('a1')!.origin = state === 'mirror' ? 'bot:telegram:1' : 'assistant:app';
    const next = { ...turn, status: state === 'running' ? 'running' : 'done', hidden: state === 'hidden',
      blocks: [...turn.blocks, watch, { ...watch, id: 'denied', status: 'denied' }] };
    return host.renderTurn(next) === before && host.renderTurn({ ...next }) === before;
  }, state);
  assert.equal(await replay('done'), true);
  assert.equal(await page.locator('.mem-line[open]').count(), 1);
  assert.equal(await page.locator('.handoff').count(), 1);
  const button = page.locator('.todo-card button');
  assert.equal(await button.count(), 1);
  await button.click();
  await page.locator('.todo-card [role=status]').filter({ hasText: '请重试' }).waitFor();
  await button.click();
  await page.getByRole('button', { name: '已确认', exact: true }).waitFor();
  assert.equal(await replay('done'), true);
  assert.equal(await button.isDisabled(), true);
  assert.match(await page.innerText('.todo-card [role=status]'), /已创建.*UTC/);
  assert.deepEqual(attempts, Array(2).fill({ turnId: 'ua1', blockId: 'w' }));
  assert.equal(await replay('hidden'), true);
  assert.equal(await button.count(), 0);
  assert.equal(await replay('running'), true);
  assert.equal(await page.locator('.mem-line,.handoff,.todo-card').count(), 0);
  assert.equal(await replay('mirror'), true);
  assert.equal(await page.locator('.mem-line,.todo-card').count(), 0);
  assert.equal(await page.locator('.handoff').count(), 1);
});

test('mode switch: the sidebar swaps lists, bot chats are read-only mirrors, new chats need no project, handoff fills the coding composer', { skip: windowsOnly, timeout: 30_000 }, async () => {
  const { startMockServer, KEY }: MockServerModule = await import(mockServerEntry);
  const server = await startMockServer({ speed: 0.01 });
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    await openWorkbench(page, `${server.url}/#key=${KEY}`);
    await page.waitForSelector('#conv-list .conv');
    const titles = () => page.$$eval('#conv-list .conv .conv-title', (els: Element[]) => els.map((e) => e.textContent));
    assert.equal(await page.getAttribute('#mode-switch [data-mode=coding]', 'aria-checked'), 'true');
    let list = await titles();
    assert.ok(list.includes('修复事件总线断线丢事件'));
    assert.ok(!list.includes('今天的编程进展') && !list.includes('小衡 · Ann'), 'assistant and bot chats are not in coding mode');

    const radios = page.locator('#mode-switch').getByRole('radio');
    assert.deepEqual((await radios.allTextContents()).map((label: string) => label.trim()), ['Coding', 'Bot']);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.fill('#input', 'coding draft');
    await radios.nth(0).focus();
    await radios.nth(0).press('ArrowRight');
    assert.equal(await radios.nth(1).getAttribute('aria-checked'), 'true');
    assert.equal(await radios.nth(0).getAttribute('tabindex'), '-1');
    assert.equal(await page.inputValue('#input'), 'coding draft');
    assert.ok(await page.isVisible('#bot-dock'));
    assert.doesNotMatch(await page.innerText('#bot-dock'),/Bunny/);
    await page.click('#bot-expand');
    assert.equal(await page.inputValue('#input'), '');
    assert.match(await page.locator('#mode-switch').evaluate((el: Element) => getComputedStyle(el, '::before').transform), /^matrix\(1, 0, 0, 1, [1-9]/);
    await page.fill('#input', 'bot draft');
    await radios.nth(1).press('Home');
    assert.equal(await page.inputValue('#input'), 'coding draft');
    await page.click('#mode-switch [data-mode=assistant]');
    await page.click('#bot-expand');
    assert.equal(await page.inputValue('#input'), 'bot draft');
    assert.equal(await page.getAttribute('html', 'data-mode'), 'assistant');
    list = await titles();
    assert.deepEqual(list, ['今天的编程进展', '小衡 · Ann']);
    assert.deepEqual(await page.$$eval('#conv-list .group-label', (els: Element[]) => els.map((e) => e.textContent)), ['助手对话', '消息渠道']);
    assert.equal(await page.textContent('#conv-list .conv[data-id=b1] .conv-tag'), 'Telegram');
    assert.equal(await page.isVisible('#chip-project'), false, 'no project chip in assistant mode');
    assert.match(await page.textContent('#chat') ?? '', /有什么可以帮你/);

    await page.click('#conv-list .conv[data-id=a1]');
    await page.waitForSelector('.mem-line');
    assert.match(await page.textContent('.mem-line summary') ?? '', /本轮记录 1 条/);
    await page.click('.mem-line summary');
    assert.match(await page.textContent('.mem-body') ?? '', /用户偏好先给结论/);
    assert.ok(await page.isVisible('.mem-body .link-btn'));
    assert.match(await page.textContent('.handoff') ?? '', /补充断线补发测试/);

    await page.click('#conv-list .conv[data-id=b1]');
    await page.waitForFunction(() => (document.getElementById('input') as HTMLTextAreaElement).disabled);
    const locked = '这是Telegram对话的记录，请在Telegram里继续回复。';
    const notice = page.locator('#read-only-notice');
    assert.ok(await notice.isVisible());
    assert.ok(await notice.evaluate(node => !node.closest('#composer')));
    assert.equal(await notice.textContent(), locked);
    assert.equal(await page.getAttribute('#input', 'placeholder'), '');
    assert.equal(await page.getAttribute('#input', 'title'), locked);
    assert.equal(await page.getAttribute('#input', 'aria-description'), locked);
    assert.ok(await page.isDisabled('#input'));
    assert.ok(await page.isDisabled('#btn-send'));

    await page.click('#btn-new');
    assert.equal(await page.isDisabled('#input'), false);
    assert.ok(await notice.isHidden());
    assert.equal(await notice.textContent(), '');
    assert.doesNotMatch(await page.locator('#input').evaluate((el: HTMLTextAreaElement) => el.placeholder), /\p{Script=Han}/u);
    await page.fill('#input', '你好');
    assert.ok(await page.isEnabled('#btn-send'));
    await page.click('#btn-send');
    await page.waitForFunction(() => document.querySelectorAll('#conv-list .conv').length === 3);
    const calls = server.state.calls.map((x: { method: string; path: string }) => `${x.method} ${x.path}`);
    assert.ok(calls.includes('POST /api/chat/assistant/conversations'), 'new assistant chats use the assistant route');
    assert.ok(!calls.includes('POST /api/chat/conversations'), 'no coding conversation (and no project) was created');

    await page.click('#conv-list .conv[data-id=a1]');
    await page.waitForSelector('.handoff button');
    await page.click('.handoff button');
    assert.equal(await page.getAttribute('html', 'data-mode'), 'coding');
    assert.equal(await page.inputValue('#input'), '补充断线补发测试并运行 node --test');
    assert.ok(!server.state.calls.some((x: { path: string; body: { text?: string } }) => x.path.endsWith('/send') && x.body.text === '补充断线补发测试并运行 node --test'), 'the draft is not sent');
    assert.ok((await titles()).includes('修复事件总线断线丢事件'));
    const upgraded = await browser.newPage();
    await upgraded.addInitScript(() => {
      localStorage.setItem('zh.v2.mode', 'assistant');
      sessionStorage.setItem('zh.v2.draft.new', 'legacy bot draft');
    });
    await openWorkbench(upgraded, `${server.url}/#key=${KEY}`);
    await upgraded.waitForSelector('.assistant-empty');
    assert.equal(await upgraded.inputValue('#input'), 'legacy bot draft');
    await upgraded.getByRole('radio', { name: 'Coding', exact: true }).click();
    assert.equal(await upgraded.inputValue('#input'), '');
    assert.equal(await upgraded.evaluate(() => sessionStorage.getItem('zh.v2.draft.new')), null);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await server.close();
  }
});

test('watch settings hide editing permissions and destinations and preserve the confirmed source on save', { skip: windowsOnly, timeout: 30_000 }, async () => {
  const { startMockServer, KEY }: MockServerModule = await import(mockServerEntry);
  const server = await startMockServer({ speed: 0.01 });
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    const base = { name: '发布关注', prompt: '查看公开版本', project: 'F:/projects/sample', schedule: { type: 'daily', time: '09:00' },
      timeZone: 'UTC', access: 'read', deliver: 'conversation', enabled: true };
    const release = { ...base, id: 'release', assistantWatch: true, releaseSourceId: 'ollama' };
    const local = { ...base, name: '编程关注', id: 'local', assistantWatch: true };
    const cron = { ...base, name: '普通任务', id: 'regular', access: 'edit', deliver: 'bot',
      conversationId: 'prior-chat', lastStatus: 'error', lastError: '上次运行失败', lastRunAt: '2026-05-12T09:00:00Z' };
    await page.route('**/api/chat/cron', route => route.fulfill({ json: { jobs: [release, local, cron] } }));
    let saved: Record<string, unknown> | undefined;
    let saves = 0;
    await page.route('**/api/chat/cron/save', route => {
      saves++;
      saved = route.request().postDataJSON();
      return route.fulfill({ json: { ...release, ...saved } });
    });
    await openWorkbench(page, `${server.url}/#key=${KEY}`);
    await page.locator('#btn-settings').click({ timeout: 5000 });
    await page.locator('.set-nav').getByRole('button', { name: '定时任务', exact: true }).click();
    const jobs = page.locator('.job-item');
    const renderError = page.locator('.set-content .field-error[role="alert"]');
    await jobs.first().or(renderError).first().waitFor({ timeout: 5000 });
    assert.deepEqual(await renderError.allTextContents(), []);
    const copy = (name: string) => jobs.filter({ hasText: name }).getByRole('button', { name: '复制', exact: true });
    assert.equal(await copy(release.name).count(), 0);
    assert.equal(await copy(local.name).count(), 0);
    assert.equal(await copy(cron.name).count(), 1);
    const edit = (name: string) => page.locator('.job-item').filter({ hasText: name }).getByRole('button', { name: '编辑' }).click();
    const form = page.locator('.job-form');
    await edit(release.name);
    assert.match(await form.innerText(), /官方发布来源\s*ollama/);
    assert.doesNotMatch(await form.innerText(), /访问权限|结果投递|可修改|推送机器人|项目目录|模型/);
    await form.getByRole('button', { name: '保存' }).click();
    await page.waitForSelector('.job-list .job-item');
    assert.deepEqual(saved, { id: release.id, name: base.name, schedule: base.schedule, timeZone: base.timeZone, enabled: true });

    await edit(local.name);
    assert.doesNotMatch(await form.innerText(), /访问权限|结果投递|可修改|推送机器人/);
    assert.match(await form.innerText(), /发送的消息/);
    await form.getByRole('button', { name: '取消' }).click();
    await edit(cron.name);
    assert.match(await form.innerText(), /访问权限/);
    assert.match(await form.innerText(), /结果投递/);
    const cancel = form.getByRole('button', { name: '取消' });
    await cancel.click();
    await copy(cron.name).click();
    assert.equal(await form.getByLabel('名称').inputValue(), cron.name + ' 副本');
    assert.equal(await form.getByRole('switch', { name: '启用当前任务' }).isChecked(), false);
    assert.equal(await form.getByLabel('访问权限').inputValue(), 'read');
    assert.equal(await form.getByLabel('结果投递').inputValue(), 'conversation');
    await form.getByLabel('名称').fill('丢弃的草稿');
    await form.getByLabel('时刻').fill('11:30');
    await cancel.click();
    await edit(cron.name);
    assert.equal(saves, 1, 'only the confirmed watch was saved');
    assert.equal(await form.getByLabel('名称').inputValue(), cron.name);
    assert.equal(await form.getByLabel('时刻').inputValue(), cron.schedule.time);
    assert.equal(await form.getByRole('switch', { name: '启用当前任务' }).isChecked(), true);
    assert.equal(await form.getByLabel('访问权限').inputValue(), cron.access);
    assert.equal(await form.getByLabel('结果投递').inputValue(), cron.deliver);
    await cancel.click();
    await copy(cron.name).click();
    await form.getByRole('button', { name: '保存' }).click();
    await jobs.first().waitFor();
    assert.equal(saves, 2);
    assert.deepEqual(saved, { ...base, name: cron.name + ' 副本', enabled: false,
      modelId: null, overlap: 'skip', timeoutMinutes: 30 });
  } finally {
    await browser.close();
    await server.close();
  }
});
