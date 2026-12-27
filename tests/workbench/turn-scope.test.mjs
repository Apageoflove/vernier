// Exercise the manual Coding controls against the real workbench in isolated, loopback-only Chromium.
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const root = realpathSync(process.env.HARNESS_DATA_ROOT);
for (const dir of [root, process.env.HARNESS_LOCAL_UI_CHROMIUM, process.env.HARNESS_PLAYWRIGHT_ROOT]) {
  assert.match(realpathSync(dir), /^E:[\\/]/i);
}
const tmp = join(root, 'tmp');
mkdirSync(tmp, { recursive: true });
for (const key of ['HARNESS_TEST_TMP', 'TEMP', 'TMP', 'TMPDIR']) process.env[key] = tmp;
const {workbench}=await import('./next-composer-fixture.mjs');

/** Open the existing tools popover and find its native keyboard controls by accessible name. */
async function tools(page) {
  const opener = page.getByRole('button', { name: '附件与发送选项' });
  await opener.press('Enter');
  const panel = page.locator('#composer-tools');
  await panel.waitFor();
  const read = panel.getByRole('checkbox', { name: '本次只读' });
  const main = panel.getByRole('checkbox', { name: '只用主线' });
  assert.equal(await read.count(), 1, 'the existing tools popover needs the read-only choice');
  assert.equal(await main.count(), 1);
  return { panel, read, main, reset: panel.getByRole('button', { name: '恢复原策略' }) };
}

/** Check the actual painted bounds as well as overflow clipped by the application shell. */
async function fits(locator) {
  const { bounds, rect, viewport } = await locator.evaluate(async el => {
    // Native popover toggle and the composer's ResizeObserver position it after opening.
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const rect = el.getBoundingClientRect();
    return { rect: rect.toJSON(), viewport: [innerWidth, innerHeight],
      bounds: [rect.left >= -1, rect.right <= innerWidth + 1, rect.top >= -1, rect.bottom <= innerHeight + 1,
        el.scrollWidth <= el.clientWidth + 1, rect.width > 0, rect.height > 0] };
  });
  assert.ok(bounds.every(Boolean), String(locator) + ' ' + JSON.stringify({ bounds, rect, viewport }));
}

test('keyboard combines and resets one-turn choices without overflowing the composer or tools at both widths', async t => {
  const { page, requests } = await workbench(t);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const { panel, read, main, reset } = await tools(page);
    await fits(panel);
    assert.match(await panel.innerText(), /项目.*命令.*联网/);
    for (let step = 0; step < 7 && !await read.evaluate(el => el === document.activeElement); step++) {
      await page.keyboard.press('Tab');
    }
    assert.ok(await read.evaluate(el => el === document.activeElement));
    await page.keyboard.press('Space');
    await page.keyboard.press('Tab');
    assert.ok(await main.evaluate(el => el === document.activeElement));
    await page.keyboard.press('Space');
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'hidden' });
    const status = page.locator('#turn-scope-status');
    assert.match(await status.innerText(), /本次只读.*只用主线/);
    await fits(status);
    await fits(page.locator('#composer'));
    await fits(page.locator('#btn-send'));
    await tools(page);
    await reset.press('Enter');
    assert.equal(await status.isVisible(), false);
    await page.keyboard.press('Escape');
  }
  assert.equal(requests.some(r => /\/(send|update)$/.test(r.path)), false);
});

/** Select through the same popover used by pointer and keyboard users. */
async function choose(page, scope) {
  const { read, main, panel } = await tools(page);
  await read.setChecked(scope.includes('read'));
  await main.setChecked(scope.includes('main'));
  await page.keyboard.press('Escape');
  await panel.waitFor({ state: 'hidden' });
}

/** Navigate via workbench actions so the real renderer and draft storage both change. */
async function open(page, id) {
  await page.evaluate(id => window.H.actions.open(id), id);
}

test('only the accepted manual turn carries its selected scope, with no change to persistent permissions', async t => {
  let sent = 0;
  const { page, input, requests, sends } = await workbench(t, { respond: r => {
    if (r.path.endsWith('/send')) return { turnId: 'accepted-' + (++sent) };
  } });
  const permission = await page.locator('#permission-label').innerText();
  for (const scope of ['read-main', 'read', 'main', undefined]) {
    if (scope) await choose(page, scope);
    const n = sent + 1;
    await input.fill('普通消息 ' + n);
    await input.press('Enter');
    await page.locator('[data-turn-id="accepted-' + n + '"]').waitFor();
    const body = sends().at(-1).body;
    assert.equal(body.scope, scope);
    assert.equal('scope' in body, !!scope);
    assert.equal('permission' in body, false);
    const badge = page.locator('[data-turn-id="accepted-' + n + '"] .user-bubble .turn-scope-info summary');
    assert.equal(await badge.count(), scope ? 1 : 0);
    if (scope) assert.equal(await badge.innerText(), scope === 'read-main' ? '本次只读 · 只用主线' : scope === 'read' ? '本次只读' : '只用主线');
    assert.equal(await page.locator('#turn-scope-status').isVisible(), false);
    assert.equal(await input.inputValue(), '');
    assert.equal(await page.locator('#permission-label').innerText(), permission);
    await open(page, 'alpha');
  }
  assert.equal(sends().length, 4);
  assert.equal(requests.some(r => r.path.endsWith('/update')), false);
});

test('a storage quota error cannot silently send with a weaker restriction', async t => {
  const { page, input, sends } = await workbench(t);
  await input.fill('不可写项目');
  await choose(page, 'main');
  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (this === sessionStorage && value === 'read-main') throw new DOMException('full', 'QuotaExceededError');
      return write.call(this, key, value);
    };
  });
  await choose(page, 'read-main');
  const status = page.locator('#turn-scope-status');
  assert.ok(await page.locator('#btn-send').isDisabled());
  assert.match(await status.innerText(), /无法保存/);
  await input.press('Enter');
  await open(page, 'beta');
  assert.equal(await status.isVisible(), false);
  await open(page, 'alpha');
  assert.equal(await input.inputValue(), '不可写项目');
  assert.match(await status.innerText(), /无法保存/);
  assert.ok(await page.locator('#btn-send').isDisabled());
  assert.equal(sends().length, 0);
  const { reset } = await tools(page);
  await reset.press('Enter');
  assert.ok(await page.locator('#btn-send').isEnabled());
  assert.equal(await status.isVisible(), false);
});

test('failure and missing turn acknowledgement preserve the restricted draft through navigation and reload', async t => {
  const { page, input, sends } = await workbench(t, { respond: r => r.path.endsWith('/send') ? {} : undefined });
  const status = page.locator('#turn-scope-status');
  await choose(page, 'read');
  await input.fill('先看代码');
  await open(page, 'beta');
  assert.equal(await status.isVisible(), false);
  await choose(page, 'main');
  await input.fill('另一份草稿');
  await open(page, 'alpha');
  assert.equal(await status.innerText(), '本次只读');
  await page.route('**/alpha/send', route => route.fulfill({ status: 409, json: { error: '模拟拒绝' } }), { times: 1 });
  await page.locator('#btn-send').click();
  await page.getByText('模拟拒绝', { exact: true }).waitFor();
  assert.equal(await input.inputValue(), '先看代码');
  assert.equal(await status.innerText(), '本次只读');
  await input.press('Enter');
  await page.locator('.toast-text').filter({ hasText: '未确认' }).waitFor();
  assert.equal(sends()[0].body.scope, 'read');
  assert.equal(await input.inputValue(), '先看代码');
  await page.reload();
  await page.locator('#chat .loading').waitFor({ state: 'detached' });
  await status.waitFor();
  assert.equal(await status.innerText(), '本次只读');
  assert.equal(await input.inputValue(), '先看代码');
  await open(page, 'beta');
  assert.equal(await status.innerText(), '只用主线');
  assert.equal(await input.inputValue(), '另一份草稿');
});

test('running, steer, queued, plan and assistant inputs cannot silently drop a restriction', async t => {
  const { page, input, sends } = await workbench(t);
  await choose(page, 'read-main');
  const status = page.locator('#turn-scope-status');
  const button = page.locator('#btn-send');
  await input.fill('/plan 设计方案');
  assert.ok(await button.isDisabled());
  assert.match(await status.innerText(), /计划/);
  await input.press('Enter');
  assert.equal(await input.inputValue(), '/plan 设计方案');
  await input.fill('请分析');
  await page.evaluate(() => {
    window.H.current().lastStatus = 'running';
    window.H.composer.sync();
  });
  assert.ok(await button.isDisabled());
  const busy = await tools(page);
  assert.ok(await busy.read.isDisabled());
  assert.ok(await busy.main.isDisabled());
  assert.ok(await busy.reset.isEnabled());
  await page.keyboard.press('Escape');
  await input.press('Enter');
  assert.equal(await input.inputValue(), '请分析');
  assert.match(await status.innerText(), /运行/);
  await page.evaluate(() => {
    window.H.current().lastStatus = 'idle';
    window.H.composer.sync();
  });
  for (const delivery of ['steer', 'followUp']) {
    assert.ok(await page.evaluate(async delivery => {
      try { await window.H.actions.send('消息', [], delivery, [], 'read'); return false; }
      catch { return true; }
    }, delivery));
  }
  await page.locator('[data-mode="assistant"]').click();
  // The dock leaves the restricted Coding draft in place and has no Coding scope controls of its own.
  const dock = page.locator('#bot-dock');
  await dock.waitFor();
  assert.match(await status.innerText(), /本次只读.*只用主线/);
  assert.equal(await input.inputValue(), '请分析');
  assert.equal(await dock.locator('#bot-message').inputValue(), '');
  assert.equal(await dock.locator('#turn-scope-status, #chip-permission').count(), 0);
  assert.equal(sends().length, 0);
  await dock.locator('#bot-expand').click();
  // Bot cannot inherit a Coding restriction or advertise unusable Coding controls.
  await page.getByRole('button', { name: '附件与发送选项' }).press('Enter');
  const assistant = page.locator('#composer-tools');
  await assistant.waitFor();
  assert.ok(await assistant.locator('#btn-attach').isVisible());
  assert.equal(await assistant.locator('#turn-scope, #scope-read, #scope-main, #scope-reset').count(), 0);
  assert.doesNotMatch(await assistant.innerText(), /Coding|本次只读|只用主线|禁止写入项目|子代理|会话授权|选择项目/iu);
  assert.equal(await page.locator('#chip-permission').isVisible(), false);
  assert.equal(await status.isVisible(), false);
  await page.keyboard.press('Escape');
  await open(page, 'alpha');
  assert.match(await status.innerText(), /本次只读.*只用主线/);
  assert.equal(sends().length, 0);
});

/** Intercept an already local API URL until the test has changed the active draft. */
async function deferRequest(page, path) {
  const gate = Promise.withResolvers();
  const seen = Promise.withResolvers();
  await page.route('**/' + path, async route => {
    seen.resolve(route.request().postDataJSON());
    await route.fulfill(await gate.promise);
  }, { times: 1 });
  return { seen: seen.promise, finish: gate.resolve };
}

/** Start a fresh manual Coding draft without selecting a real project. */
async function fresh(page) {
  return page.evaluate(() => {
    const project = window.H.state.convs.get('alpha').project;
    window.H.actions.newChat(project);
    return { id: 'created', title: '临时会话', origin: 'user', project, mode: 'chat', lastStatus: 'idle' };
  });
}

test('switching during project selection discards the late choice and closes the previous draft tools', async t => {
  const { page, input, requests } = await workbench(t);
  await choose(page, 'read');
  await input.fill('原项目');
  await page.evaluate(() => {
    window.H.projects.choose = () => new Promise(resolve => { window.finishChoosing = resolve; });
    window.picking = window.H.composer.pickProject();
  });
  await open(page, 'beta');
  await page.evaluate(async () => { window.finishChoosing('E:/fixture/other'); await window.picking; });
  assert.ok(!requests.some(r => r.path.endsWith('/export-text') || r.path.endsWith('/update')), 'do not copy the new conversation');
  assert.equal(await page.locator('#turn-scope-status').isVisible(), false);
  const { panel } = await tools(page);
  await open(page, 'alpha');
  assert.equal(await panel.isVisible(), false);
  assert.equal(await input.inputValue(), '原项目');
  assert.equal(await page.locator('#turn-scope-status').innerText(), '本次只读');
});

test('a pending restricted message cannot be overwritten by input history before a failure', async t => {
  const turns = [{ id: 'history', conversationId: 'alpha', userText: '历史输入', blocks: [], status: 'done' }];
  const { page, input } = await workbench(t, { turns });
  const post = await deferRequest(page, 'alpha/send');
  await choose(page, 'main');
  await input.fill('要保留的消息');
  await input.press('Enter');
  assert.equal((await post.seen).scope, 'main');
  await input.press('ArrowUp');
  const { read, reset } = await tools(page);
  const locked = await Promise.all([read, reset, page.locator('#btn-attach'), page.locator('#chip-project')].map(el => el.isDisabled()));
  post.finish({ status: 409, json: { error: '发送被拒绝' } });
  await page.getByText('发送被拒绝', { exact: true }).waitFor();
  assert.equal(await input.inputValue(), '要保留的消息');
  assert.equal(await page.locator('#turn-scope-status').innerText(), '只用主线');
  assert.ok(locked.every(Boolean));
  assert.ok(await reset.isEnabled());
});

test('switching while creating a conversation cancels the stale send and keeps the new draft isolated', async t => {
  const { page, input, sends } = await workbench(t);
  const created = await fresh(page);
  const pending = await deferRequest(page, 'api/chat/conversations');
  await choose(page, 'read');
  await input.fill('新对话里的只读草稿');
  await input.press('Enter');
  const body = await pending.seen;
  assert.equal('scope' in body, false);
  assert.equal('permission' in body, false);
  await open(page, 'beta');
  await choose(page, 'main');
  await input.fill('保留这里的内容');
  pending.finish({ json: created });
  await page.waitForFunction(() => document.querySelector('.toast-text')?.textContent.includes('切换') ||
    window.H.state.currentId === 'created');
  assert.equal(await page.evaluate(() => window.H.state.currentId), 'beta');
  assert.equal(sends().length, 0);
  assert.equal(await input.inputValue(), '保留这里的内容');
  assert.equal(await page.locator('#turn-scope-status').innerText(), '只用主线');
  await fresh(page);
  assert.equal(await input.inputValue(), '新对话里的只读草稿');
  assert.equal(await page.locator('#turn-scope-status').innerText(), '本次只读');
});

test('the first scoped send follows the newly created conversation even if its response arrives elsewhere', async t => {
  const { page, input, requests } = await workbench(t);
  const created = await fresh(page);
  await page.route('**/api/chat/conversations', route => route.fulfill({ json: created }), { times: 1 });
  await page.route('**/api/chat/conversations/created', route => route.fulfill({ json: { conversation: created, turns: [] } }));
  const post = await deferRequest(page, 'created/send');
  await choose(page, 'read-main');
  await input.fill('只读，无需建工作树');
  await input.press('Enter');
  assert.equal((await post.seen).scope, 'read-main');
  await open(page, 'beta');
  await choose(page, 'main');
  await input.fill('另一个会话');
  post.finish({ status: 409, json: { error: '模拟晚到的失败' } });
  await page.getByText('模拟晚到的失败', { exact: true }).waitFor();
  assert.equal(await input.inputValue(), '另一个会话');
  assert.equal(await page.locator('#turn-scope-status').innerText(), '只用主线');
  await open(page, 'created');
  assert.equal(await input.inputValue(), '只读，无需建工作树');
  assert.match(await page.locator('#turn-scope-status').innerText(), /本次只读.*只用主线/);
  assert.ok(!requests.some(r => r.path.includes('/worktrees/')));
  await fresh(page);
  assert.equal(await input.inputValue(), '');
  assert.equal(await page.locator('#turn-scope-status').isVisible(), false);
});

test('late success clears only its sending draft while the active draft keeps its own choice', async t => {
  const { page, input } = await workbench(t);
  const post = await deferRequest(page, 'alpha/send');
  await choose(page, 'read');
  await input.fill('第一条');
  await input.press('Enter');
  assert.equal((await post.seen).scope, 'read');
  await open(page, 'beta');
  await choose(page, 'read-main');
  await input.fill('第二条');
  const response = page.waitForResponse(r => r.url().endsWith('/alpha/send'));
  post.finish({ json: { turnId: 'accepted' } });
  await response;
  assert.equal(await input.inputValue(), '第二条');
  assert.match(await page.locator('#turn-scope-status').innerText(), /本次只读.*只用主线/);
  await open(page, 'alpha');
  assert.equal(await page.locator('#turn-scope-status').isVisible(), false);
  assert.equal(await input.inputValue(), '');
});

test('history uses the host turn scope, with a keyboard-readable explanation and no label on legacy turns', async t => {
  const turns = ['read-main', 'main', undefined].map((scope, i) => ({
    id: 'past-' + i, conversationId: 'alpha', userText: '原消息' + i, scope, blocks: [], status: 'done',
    startedAt: '2026-12-11T01:00:00.000Z', endedAt: '2026-12-11T01:00:01.000Z',
  }));
  const { page } = await workbench(t, { turns });
  await page.setViewportSize({ width: 390, height: 844 });
  const tag = page.locator('[data-turn-id="past-0"] .user-bubble .turn-scope-info');
  assert.equal(await tag.count(), 1);
  assert.equal(await page.locator('[data-turn-id="past-2"] .turn-scope-info').count(), 0);
  await choose(page, 'read');
  assert.equal(await page.locator('[data-turn-id="past-1"] .turn-scope-info summary').innerText(), '只用主线');
  const summary = tag.locator('summary');
  await summary.press('Enter');
  assert.match(await tag.innerText(), /项目.*命令.*联网.*子代理/);
  await tag.scrollIntoViewIfNeeded();
  await fits(tag);
  await summary.press('Space');
  assert.equal(await tag.getAttribute('open'), null);
});

test('manual turn diagnostics stay collapsed and local, with an optional control outside the refreshed view', async t => {
  const { page, requests } = await workbench(t);
  const turnId = '00000000-0000-4000-8000-000000000001';
  const conversationId = '00000000-0000-4000-8000-000000000002';
  const whyRequests = () => requests.filter(r => r.path.endsWith('/why'));
  const result = await page.evaluate(({ turnId, conversationId }) => {
    const H = window.H, key = 'harness.showTurnWhy';
    const scripts = Array.from(document.scripts).filter(s => s.defer).map(s => s.getAttribute('src'));
    const loaded = !!H.faultReplay && scripts.indexOf('/fault-replay.js') > scripts.indexOf('/ui.js')
      && scripts.indexOf('/fault-replay.js') < scripts.indexOf('/workspace.js');
    const turn = { conversationId, id: turnId, status: 'done', userText: '查看记录', blocks: [] };
    const conversation = { ...H.current(), id: conversationId, origin: 'user' };
    H.state.convs.set(conversationId, conversation);
    H.state.currentId = conversationId;
    // The Svelte renderer keys each article by turn ID. Evaluate every independent eligibility
    // case in its own article so moving the panel under test cannot detach a later probe.
    const details = (patch = {}) => H.renderTurn({ ...turn, id:crypto.randomUUID(), ...patch }).querySelector('.turn-why');
    const calls = [];
    H.faultReplay = { control(t) {
      calls.push([t.conversationId, t.id, t.status]);
      return H.h('button', { type: 'button', text: '回放控件测试' });
    } };
    const denied = [];
    for (const origin of ['automation:task', 'cron:task', 'assistant:chat', 'bot:channel:id']) {
      conversation.origin = origin;
      if (details()) denied.push(origin);
    }
    conversation.origin = 'user';
    for (const status of ['running', 'unknown']) if (details({ status })) denied.push(status);
    if (details({ id: 'temporary' })) denied.push('temporary');
    if (details({ conversationId: 'alpha' })) denied.push('non-uuid conversation');
    history.replaceState(null, '', '/m/');
    if (details()) denied.push('paired');
    history.replaceState(null, '', '/');
    localStorage.setItem(key, '0');
    if (details()) denied.push('disabled');
    localStorage.removeItem(key);
    const panel = details({id:turnId});
    if (panel) document.querySelector('#chat').append(panel);
    delete H.faultReplay;
    const legacy = ['done', 'incomplete', 'aborted', 'error'].every(status => !!details({ status }));
    H.faultReplay = {};
    const missing = details();
    return { loaded, denied, calls, legacy, missing: !!missing && missing.children.length === 2 };
  }, { conversationId, turnId });
  assert.ok(result.loaded, 'load the deferred replay script between UI and rendering');
  assert.deepEqual(result.denied, []);
  assert.deepEqual(result.calls, [[conversationId, turnId, 'done']]);
  assert.ok(result.legacy && result.missing);
  const panel = page.locator('#chat > .turn-why');
  assert.equal(await panel.getAttribute('open'), null);
  assert.equal(whyRequests().length, 0);
  const summary = panel.locator('summary');
  assert.equal(await summary.innerText(), '为什么这样运行');
  await summary.press('Enter');
  await panel.getByRole('status').filter({ hasText: '重新展开' }).waitFor();
  const replay=panel.getByRole('button',{name:'回放控件测试'});
  assert.equal(await replay.innerText(),'回放控件测试');
  assert.equal(await panel.locator('[role=status] button').count(),0,'replay must be outside refreshed details');
  const stable=await replay.elementHandle();
  assert.deepEqual(whyRequests().map(r => r.path), ['/api/chat/conversations/' + conversationId + '/turns/' + turnId + '/why']);
  await summary.press('Space');
  await page.waitForFunction(() => !document.querySelector('#chat > .turn-why [role=status]').textContent);
  assert.equal(await panel.locator('button').filter({hasText:'回放控件测试'}).count(), 1);
  assert.equal(await stable.evaluate(el=>el.isConnected),true);
});

/** Open only through the normal composer, including when returning to a folded note. */
async function privateNote(page, resume = false) {
  const { panel } = await tools(page);
  const button = panel.getByRole('button', { name: /隐私只留本机/ });
  assert.equal(await button.count(), 1);
  assert.equal((await button.innerText()).includes('恢复'), resume);
  await button.press('Enter');
  const dialog = page.getByRole('dialog', { name: '隐私只留本机' });
  await dialog.waitFor();
  assert.equal(await panel.isVisible(), false);
  assert.equal(await page.locator('dialog:modal').count(), 1);
  const note = dialog.getByRole('textbox', { name: '临时便笺' });
  assert.ok(await note.evaluate(el => el === document.activeElement && el.form === null));
  return { dialog, note };
}

test('private note is a separate keyboard modal with bounded text, focus return and irreversible clearing', async t => {
  const { page, input, sends } = await workbench(t);
  await input.fill('保留原来的公开草稿');
  await choose(page, 'read');
  await page.setViewportSize({ width: 390, height: 680 });
  const { dialog, note } = await privateNote(page);
  assert.equal(await note.inputValue(), '');
  assert.match(await dialog.innerText(), /只在当前窗口临时保留，关闭窗口清空，不发给模型或工具/);
  await fits(dialog);
  await fits(note);
  const limit = await note.evaluate(el => el.maxLength);
  assert.ok(limit > 0 && limit <= 10000);
  await page.keyboard.insertText('字'.repeat(limit + 1));
  assert.equal((await note.inputValue()).length, limit);
  assert.ok((await dialog.innerText()).includes(limit + ' / ' + limit));
  await note.fill('私密甲\n原样保留  ');
  await note.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  assert.ok(await page.locator('#btn-composer-tools').evaluate(el => el === document.activeElement));
  assert.equal(await input.inputValue(), '保留原来的公开草稿');
  assert.equal(await page.locator('#turn-scope-status').innerText(), '本次只读');
  await privateNote(page, true);
  assert.equal(await note.inputValue(), '私密甲\n原样保留  ');
  await dialog.getByRole('button', { name: '彻底清空' }).press('Enter');
  await dialog.waitFor({ state: 'detached' });
  await privateNote(page);
  await note.press('Control+z');
  assert.equal(await note.inputValue(), '');
  await dialog.getByRole('button', { name: '收起' }).press('Enter');
  assert.equal(await input.inputValue(), '保留原来的公开草稿');
  assert.equal(sends().length, 0);
});

test('private note follows only its existing conversation and is forgotten on deletion or reload', async t => {
  const { page } = await workbench(t);
  const { dialog, note } = await privateNote(page);
  await note.fill('甲的便笺');
  await open(page, 'beta');
  assert.equal(await dialog.count(), 0);
  await privateNote(page);
  assert.equal(await note.inputValue(), '');
  await note.fill('乙的便笺');
  await dialog.getByRole('button', { name: '收起' }).click();
  await open(page, 'alpha');
  await privateNote(page, true);
  assert.equal(await note.inputValue(), '甲的便笺');
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('harness:event', {
    detail: { type: 'conversation_deleted', conversationId: 'alpha' },
  })));
  assert.equal(await dialog.count(), 0);
  await privateNote(page);
  assert.equal(await note.inputValue(), '');
  await fresh(page);
  assert.equal(await dialog.count(), 0);
  const { panel } = await tools(page);
  assert.ok(await panel.getByRole('button', { name: /隐私只留本机/ }).isDisabled());
  assert.match(await panel.innerText(), /先选.*会话/);
  await page.keyboard.press('Escape');
  await open(page, 'beta');
  await privateNote(page, true);
  assert.equal(await note.inputValue(), '乙的便笺');
  await page.reload();
  await page.locator('#chat .loading').waitFor({ state: 'detached' });
  await open(page, 'beta');
  await privateNote(page);
  assert.equal(await note.inputValue(), '');
});

test('private note blocks copying, files and shortcut propagation without changing ordinary input', async t => {
  const { page, input, sends } = await workbench(t);
  await input.fill('普通草稿');
  const { note } = await privateNote(page);
  await note.fill('仅供测试的便笺');
  const leaked = await note.evaluate(area => {
    const leaks = [];
    for (const k of ['autocomplete', 'autocorrect', 'autocapitalize']) {
      if (area.getAttribute(k) !== 'off') leaks.push(k);
    }
    if (area.spellcheck || area.translate || area.getAttribute('writingsuggestions') !== 'false') leaks.push('suggestions');
    // Use synthetic events and a private data transfer, never the machine's clipboard.
    const data = new DataTransfer();
    data.setData('text/html', '<b>不得导入</b>');
    data.items.add(new File(['fixture'], 'blocked.png', { type: 'image/png' }));
    const fire = (event, target = area) => {
      if (target.dispatchEvent(event)) leaks.push(event.inputType || event.key || event.type);
    };
    const opt = { bubbles: true, cancelable: true };
    for (const type of ['copy', 'cut', 'paste']) fire(new ClipboardEvent(type, { ...opt, clipboardData: data }));
    for (const type of ['dragstart', 'dragover', 'drop']) fire(new DragEvent(type, { ...opt, dataTransfer: data }));
    fire(new DragEvent('drop', { ...opt, dataTransfer: data }), document.querySelector('#center'));
    for (const inputType of ['insertFromPaste', 'insertFromDrop', 'deleteByCut']) {
      fire(new InputEvent('beforeinput', { ...opt, inputType }));
    }
    fire(new MouseEvent('contextmenu', opt));
    for (const key of ['c', 'x', 'f', 'p', 's', 'k', 'm', 'Enter', 'Insert']) {
      fire(new KeyboardEvent('keydown', { ...opt, key, ctrlKey: true }));
    }
    if (!area.dispatchEvent(new KeyboardEvent('keydown', { ...opt, key: 'v', ctrlKey: true }))) leaks.push('plain paste disabled');
    return leaks;
  });
  assert.deepEqual(leaked, []);
  await note.press('Control+2');
  assert.equal(await page.evaluate(() => window.H.state.currentId), 'alpha');
  assert.equal(await page.locator('dialog[open]').count(), 1);
  assert.equal(await note.inputValue(), '仅供测试的便笺');
  assert.equal(await input.inputValue(), '普通草稿');
  assert.equal(await page.locator('#attachments [data-att-id]').count(), 0);
  assert.equal(sends().length, 0);
});

/** Keep clipboard fixtures local even for the mixed-file case. */
async function pasteNote(note, text, mixed = false) {
  return note.evaluate((area, { text, mixed }) => {
    const data = new DataTransfer();
    data.setData('text/plain', text);
    if (mixed) {
      data.setData('text/html', '<b>不可引入样式</b><img src="/never-fetch">');
      data.items.add(new File(['fixture'], 'note.png', { type: 'image/png' }));
    }
    const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data });
    area.dispatchEvent(event);
    return [area.selectionStart, area.selectionEnd, event.defaultPrevented];
  }, { text, mixed });
}

test('private note replaces just the selection with clipboard text and clips long logs before the suffix', async t => {
  const { page, input, sends } = await workbench(t);
  const { note, dialog } = await privateNote(page);
  await note.fill('左选区右');
  await note.evaluate(el => el.setSelectionRange(1, 3));
  assert.deepEqual(await pasteNote(note, 'a\r\n中'), [4, 4, true]);
  assert.equal(await note.inputValue(), '左a\n中右');
  assert.deepEqual(await pasteNote(note, '文B', true), [6, 6, true]);
  assert.equal(await note.inputValue(), '左a\n中文B右');
  await note.evaluate(el => el.setSelectionRange(1, 6));
  assert.deepEqual(await pasteNote(note, 'a'.repeat(3997) + '😀z'), [3998, 3998, true]);
  assert.equal(await note.inputValue(), '左' + 'a'.repeat(3997) + '右');
  assert.deepEqual(await pasteNote(note, '超长'.repeat(2300)), [3999, 3999, true]);
  assert.equal(await note.inputValue(), '左' + 'a'.repeat(3997) + '超右');
  assert.match(await dialog.innerText(), /4000 \/ 4000/);
  assert.match(await dialog.innerText(), /纯文本/);
  assert.equal(await input.inputValue(), '');
  assert.equal(await page.locator('#attachments [data-att-id]').count(), 0);
  assert.equal(sends().length, 0);
});

test('private note IME and Enter stay isolated from previews, storage and the next send', async t => {
  const { page, input, requests, sends } = await workbench(t);
  const token = 'LOCAL_NOTE_CANARY_' + crypto.randomUUID();
  const traffic = [];
  page.on('request', r => traffic.push([r.url(), r.postData(), r.headers()]));
  await input.fill('对话原文');
  await page.evaluate(token => {
    const write = Storage.prototype.setItem;
    window.noteLeaks = [];
    Storage.prototype.setItem = function (key, value) {
      if ((key + value).includes(token)) window.noteLeaks.push('storage');
      return write.call(this, key, value);
    };
    for (const type of ['input', 'beforeinput', 'compositionupdate', 'compositionend', 'keydown', 'keyup', 'paste']) {
      document.addEventListener(type, event => {
        if (event.target.closest?.('.private-note')) window.noteLeaks.push(type);
      });
    }
  }, token);
  const { note, dialog } = await privateNote(page);
  await pasteNote(note, token, true);
  assert.equal(await note.inputValue(), token);
  await note.press('End');
  const ime = await page.context().newCDPSession(page);
  await ime.send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 });
  await note.dispatchEvent('keydown', { key: 'Enter', isComposing: true, keyCode: 229 });
  await ime.send('Input.insertText', { text: '中' });
  await note.press('Enter');
  await page.keyboard.insertText('下一行');
  await note.press('Control+Enter');
  const expected = token + '中\n下一行';
  assert.equal(await note.inputValue(), expected);
  // Cover the 300 ms debounced skill route preview before checking the draft and network.
  await page.waitForTimeout(380);
  assert.equal(sends().length, 0);
  assert.equal(await input.inputValue(), '对话原文');
  await note.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  await privateNote(page, true);
  assert.equal(await note.inputValue(), expected);
  await dialog.getByRole('button', { name: '收起' }).click();
  await input.press('Enter');
  await page.locator('[data-turn-id="sent"]').waitFor();
  assert.equal(sends().length, 1);
  assert.equal(sends()[0].body.text, '对话原文');
  assert.ok(!JSON.stringify([traffic, requests]).includes(token));
  assert.ok(!traffic.some(([url]) => url.endsWith('/never-fetch')));
  const leaks = await page.evaluate(token => {
    if (JSON.stringify([localStorage, sessionStorage, window.H.state]).includes(token)) window.noteLeaks.push('state');
    if (document.body.innerText.includes(token) || Array.from(document.querySelectorAll('textarea,input')).some(a => a.value.includes(token))) {
      window.noteLeaks.push('DOM');
    }
    return window.noteLeaks;
  }, token);
  assert.deepEqual(leaks, []);
});
