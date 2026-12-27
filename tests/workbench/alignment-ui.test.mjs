/* Chromium acceptance for the served workbench, using loopback responses only. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { modelId, workbench } from './alignment-ui-fixture.mjs';

/** Supply PNG bytes to the normal paste listener without touching the system clipboard. */
async function pasteImage(input) {
  const handled = await input.evaluate(async area => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 4;
    const blob = await new Promise(done => canvas.toBlob(done, 'image/png'));
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([blob], 'sample.png', { type: 'image/png' }));
    return !area.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
  });
  assert.ok(handled);
  await input.page().locator('#attachments .att-media:not(.att-processing) img').waitFor();
}

/** Read text and media in DOM reading order without consulting composer internals. */
async function fragments(page) {
  const parts = await page.locator('#attachments > *').evaluateAll(nodes => nodes.map(node => {
    const rect = node.getBoundingClientRect();
    const label = node.querySelector('button')?.getAttribute('aria-label');
    return { text: node.hasAttribute('data-att-id') ? label?.replace(/^移除 /, '') : node.textContent,
      visible: node.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && rect.width > 0 && rect.height > 0,
      left: rect.left, right: rect.right };
  }));
  // Every sample fits on one line at the fixed desktop viewport. CSS reordering must also fail.
  for (const [i, part] of parts.entries()) {
    assert.ok(part.visible, 'Invisible fragment: ' + part.text);
    if (i) assert.ok(parts[i - 1].right <= part.left + 1, 'Visual order differs from reading order');
  }
  return parts.map(part => part.text);
}

test('11 · typed text surrounds a pasted PNG in the visible draft and the send payload', async t => {
  const { page, input, sends } = await workbench(t);
  await input.click();
  await page.keyboard.insertText('看');
  await pasteImage(input);
  await page.keyboard.insertText('这里');
  assert.equal(await input.inputValue(), '看这里');
  assert.deepEqual(await fragments(page), ['看', 'sample.png', '这里']);
  assert.deepEqual(sends(), []);
  const response = page.waitForResponse(r => r.url().endsWith('/conversations/alpha/send'));
  await page.locator('#btn-send').click();
  assert.ok((await response).ok());
  assert.equal(sends().length, 1);
  const { text, attachments } = sends()[0].body;
  assert.equal(text, '看这里');
  assert.deepEqual(attachments.map(a => [a.kind, a.name, a.textOffset]), [['image', 'sample.png', 1]]);
  assert.ok(attachments[0].dataBase64.length > 0);
});

/** Wait until a sidebar selection's GET completes and the real conversation view is ready. */
async function switchProject(page, id) {
  const row = page.locator('.conv[data-id="' + id + '"]');
  const loaded = page.waitForResponse(r => r.url().endsWith('/conversations/' + id));
  await row.click();
  assert.ok((await loaded).ok());
  await page.locator('#chat .loading').waitFor({ state: 'detached' });
  assert.equal(await row.getAttribute('aria-current'), 'page');
}

test('11 · drag before an earlier paste, undo, redo and switch projects without reordering the wire', async t => {
  const { page, input, sends, dragFile } = await workbench(t);
  await input.click();
  await page.keyboard.insertText('看');
  await pasteImage(input);
  await page.keyboard.insertText('这里');
  await input.press('Home');
  const rect = await input.boundingBox();
  const client = await page.context().newCDPSession(page);
  const drop = { x: rect.x + 10, y: rect.y + 10, data: { items: [], files: [dragFile], dragOperationsMask: 1 } };
  for (const type of ['dragEnter', 'dragOver']) await client.send('Input.dispatchDragEvent', { type, ...drop });
  await page.locator('#composer-drop').waitFor();
  await client.send('Input.dispatchDragEvent', { type: 'drop', ...drop });
  await page.locator('#composer-drop').waitFor({ state: 'hidden' });
  await page.locator('#attachments .att-media:not(.att-processing)').nth(1).waitFor();
  const ordered = ['favicon-32.png', '看', 'sample.png', '这里'];
  assert.deepEqual(await fragments(page), ordered);
  await input.press('Control+z');
  assert.deepEqual(await fragments(page), ['看', 'sample.png', '这里']);
  await input.press('Control+y');
  assert.deepEqual(await fragments(page), ordered);
  await switchProject(page, 'beta');
  assert.equal(await input.inputValue(), '');
  assert.deepEqual(await fragments(page), []);
  await input.fill('乙的草稿');
  await switchProject(page, 'alpha');
  assert.equal(await input.inputValue(), '看这里');
  assert.deepEqual(await fragments(page), ordered);
  assert.deepEqual(sends(), []);
  const sent = page.waitForResponse(r => r.url().endsWith('/conversations/alpha/send'));
  await page.locator('#btn-send').click();
  assert.ok((await sent).ok());
  assert.equal(sends().length, 1);
  const { text, attachments } = sends()[0].body;
  assert.equal(text, '看这里');
  assert.deepEqual(attachments.map(a => [a.name, a.textOffset]), [['favicon-32.png', 0], ['sample.png', 1]]);
  await switchProject(page, 'beta');
  assert.equal(await input.inputValue(), '乙的草稿');
  assert.deepEqual(await fragments(page), []);
});

test('11 · Chromium IME confirmation retains the draft and advances the PNG anchor only once', async t => {
  const { page, input, sends } = await workbench(t);
  await input.fill('看');
  await pasteImage(input);
  await page.keyboard.insertText('这里');
  await input.press('Home');
  const client = await page.context().newCDPSession(page);
  // Chromium emits real composition events. The raw Enter has no separate newline character event.
  await client.send('Input.imeSetComposition', { text: 'qing', selectionStart: 4, selectionEnd: 4 });
  await client.send('Input.imeSetComposition', { text: '请', selectionStart: 1, selectionEnd: 1 });
  assert.equal(await input.inputValue(), '请看这里');
  const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
  await client.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...enter });
  await client.send('Input.dispatchKeyEvent', { type: 'keyUp', ...enter });
  await client.send('Input.insertText', { text: '请' });
  assert.deepEqual(await fragments(page), ['请看', 'sample.png', '这里']);
  await input.press('Control+z');
  assert.deepEqual(await fragments(page), ['看', 'sample.png', '这里']);
  await input.press('Control+Shift+z');
  assert.deepEqual(await fragments(page), ['请看', 'sample.png', '这里']);
  assert.deepEqual(sends(), []);
  const sent = page.waitForResponse(r => r.url().endsWith('/conversations/alpha/send'));
  await page.locator('#btn-send').click();
  assert.ok((await sent).ok());
  assert.equal(sends().length, 1);
  assert.equal(sends()[0].body.text, '请看这里');
  assert.deepEqual(sends()[0].body.attachments.map(a => a.textOffset), [2]);
});

/** Collect the actual Chromium download, including its filename and every byte. */
async function download(page, button, filename) {
  const received = page.waitForEvent('download');
  await button.click();
  const file = await received;
  assert.equal(file.suggestedFilename(), filename);
  const path = await file.path();
  assert.match(path, /^E:[\\/]/i);
  return readFile(path);
}

test('12 · Settings renders five usage cards and downloads the displayed ledger exactly once', async t => {
  const path = '/api/chat/insights/usage-center';
  const { page, requests, sends } = await workbench(t, { respond: r => r.path === path ? ledger() : undefined });
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '用量中心', exact: true }).click();
  const center = page.locator('.usage-center');
  await center.locator('.uc-cards').waitFor();
  const metrics = center.locator('.uc-metric');
  assert.deepEqual(await metrics.evaluateAll(nodes => nodes.map(n =>
    [n.querySelector('dt').innerText, n.querySelector('dd').innerText])), [
    ['费用', '￥1.25'], ['Token', '15'], ['缓存读取', '2'], ['推理 Token', '4'], ['请求数', '1'],
  ]);
  assert.equal(await center.locator('.uc-week').count(), 53);
  assert.equal(await center.locator('.uc-day').count(), 371);
  assert.equal(await center.locator('.uc-trend rect').count(), 371);
  await center.locator('.uc-agent summary').click();
  await center.locator('.uc-agent').getByText(modelId, { exact: true }).waitFor();
  const csv = await download(page, center.getByRole('button', { name: '导出 CSV' }), 'usage-2025-12-07-2026-12-12.csv');
  const [header, row, trailing] = csv.toString('utf8').split('\r\n');
  assert.ok(header.startsWith('\uFEFF"请求 ID","轮次 ID"'));
  assert.equal(row, `"req-1","turn-1","2026-12-12T01:02:03Z","2026-12-12","chat","local","'@writer","${modelId}","未上报","1","5","2","1","7","4","15","1.25","CNY","gateway"`);
  assert.equal(trailing, '');
  assert.deepEqual(requests.filter(r => r.path === path).map(r => [r.method, r.query]), [['GET', '?days=371']]);
  assert.deepEqual(sends(), []);
});

/** A frozen Shanghai-day ledger with one measured request and 370 blank days. */
function ledger() {
  const summary = { tokens: 15, cacheRead: 2, reasoningTokens: 4, requests: 1, costs: [{ currency: 'CNY', amount: 1.25 }] };
  const trend = Array.from({ length: 371 }, (_, i) => ({
    date: new Date(Date.UTC(2026, 11, 12 - 370 + i)).toISOString().slice(0, 10), selected: true,
    ...(i === 370 ? summary : { tokens: null, requests: 0 }),
  }));
  const row = { requestId: 'req-1', turnId: 'turn-1', at: '2026-12-12T01:02:03Z', date: '2026-12-12', stage: 'chat',
    channel: 'local', agent: '@writer', model: modelId, input: 5, cacheRead: 2, cacheWrite: 1, output: 7,
    reasoningTokens: 4, tokens: 15, cost: 1.25, currency: 'CNY', costSource: 'gateway' };
  return {
    from: trend[0].date, to: row.date, filters: { channel: '', agent: '', model: '' },
    options: { channel: [row.channel], agent: [row.agent], model: [modelId] },
    summary, trend, weeks: Array.from({ length: 53 }, (_, i) => trend.slice(7 * i, 7 * i + 7)),
    channels: [{ ...summary, key: row.channel }], agents: [{ ...summary, key: row.agent, models: [{ ...summary, key: modelId }] }],
    rows: [row],
  };
}

test('13 · Knowledge imports, previews, downloads and replaces the selected library original with its revision', async t => {
  const endpoint = '/api/chat/knowledge/originals';
  const source = Buffer.from('原件 <b>文本</b>\r\n');
  const replacement = Buffer.from('更新的原件\n');
  const library = { id: 'manual', name: '操作手册', scope: { kind: 'private' }, canManage: true, revision: 3 };
  const doc = { id: 'doc-1', libraryId: 'manual', version: 1, revision: 7, filename: 'notes.txt',
    format: 'text', active: true, canManage: true, indexState: 'original-only' };
  let items = [];
  const { page, requests, sends } = await workbench(t, { respond({ path, body }) {
    if (path === '/api/chat/knowledge') return { status: { mode: 'keyword', vector: 'disabled' }, items: [] };
    if (path !== endpoint) return;
    switch (body.op) {
      case 'list': return { libraries: [library], items };
      case 'import': items = [doc]; return doc;
      case 'preview': return { text: source.toString(), byteLength: source.length, truncated: false };
      case 'ticket': return { token: 'one-use-local' };
      case 'read': return { document: doc, base64: source.toString('base64') };
      case 'replace': items = [{ ...doc, version: 2, revision: 8, filename: 'updated.txt' }]; return items[0];
    }
  } });
  await page.getByRole('button', { name: '知识库', exact: true }).click();
  const panel = page.getByRole('region', { name: '栏目与原件' });
  const upload = panel.getByLabel('导入原件', { exact: true });
  await upload.setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: source });
  const row = panel.locator('.knowledge-row').filter({ hasText: 'notes.txt' });
  await row.getByRole('button', { name: '预览' }).click();
  const preview = panel.locator('pre');
  await preview.waitFor();
  assert.equal(await preview.textContent(), source.toString());
  assert.equal(await preview.locator('b').count(), 0);
  const bytes = await download(page, row.getByRole('button', { name: '下载原件' }), 'notes.txt');
  assert.deepEqual(bytes, source);
  await row.getByLabel('替换原件 notes.txt').setInputFiles({ name: 'updated.txt', mimeType: 'text/plain', buffer: replacement });
  const confirm = page.getByRole('dialog', { name: '替换原件' });
  await confirm.waitFor();
  assert.equal(requests.filter(r => r.body?.op === 'replace').length, 0);
  await confirm.getByRole('button', { name: '替换', exact: true }).click();
  await panel.locator('.knowledge-row').filter({ hasText: 'updated.txt' }).getByText(/v2/).waitFor();
  assert.equal(await row.count(), 0);
  const ops = requests.filter(r => r.path === endpoint);
  assert.ok(ops.every(r => r.method === 'POST'));
  const scope = { sessionId: 'alpha' };
  assert.deepEqual(ops.map(r => r.body), [
    { ...scope, op: 'list' },
    { ...scope, op: 'import', libraryId: 'manual', filename: 'notes.txt', base64: source.toString('base64') },
    { ...scope, op: 'list' },
    { ...scope, op: 'preview', documentId: 'doc-1', version: 1 },
    { ...scope, op: 'ticket', documentId: 'doc-1', version: 1 },
    { ...scope, op: 'read', token: 'one-use-local' },
    { ...scope, op: 'replace', id: 'doc-1', expectedRevision: 7, filename: 'updated.txt', base64: replacement.toString('base64') },
    { ...scope, op: 'list' },
  ]);
  assert.deepEqual(sends(), []);
});

/** Open a real modal and require a deliberate model choice before the first call. */
async function optimizer(page) {
  await page.getByRole('button', { name: '优化草稿', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '优化草稿' });
  const generate = dialog.getByRole('button', { name: '生成建议', exact:true });
  assert.ok(await generate.isDisabled());
  await dialog.getByRole('combobox',{name:'优化模型'}).click();
  await dialog.getByRole('option',{name:new RegExp(modelId)}).click();
  const apply = dialog.getByRole('button', { name: '应用到草稿' });
  assert.equal(await apply.count(), 0);
  return { dialog, generate, apply };
}

const optimizePath = '/api/chat/prompt-optimize';
const usage = { input: 10, cacheRead: 3, cacheWrite: 2, output: 9, totalTokens: 24 };

test('16 · an abandoned optimization cannot overwrite a newer suggestion or another project', async t => {
  const pending = Promise.withResolvers();
  t.after(() => pending.resolve({}));
  const original = '甲的草稿';
  const next = '乙的草稿';
  const { page, input, requests, sends } = await workbench(t, { respond({ path, body }) {
    if (path !== optimizePath) return;
    if (body.text === original) return pending.promise;
    return { text: '乙的建议', modelId, maxTokens: 512, reason: null, usage };
  } });
  await input.fill(original);
  const first = await optimizer(page);
  const calls = () => requests.filter(r => r.path.startsWith(optimizePath));
  assert.deepEqual(calls(), []);
  const started = page.waitForRequest(r => r.url().endsWith(optimizePath));
  await first.generate.click();
  await started;
  assert.ok(await first.generate.isDisabled());
  await first.dialog.getByRole('button', { name: '取消' }).click();
  await switchProject(page, 'beta');
  await input.fill(next);
  const second = await optimizer(page);
  await second.generate.click();
  const edit = second.dialog.locator('#prompt-optimize-edit');
  await edit.waitFor();
  assert.equal(await edit.inputValue(), '乙的建议');
  const arrived = page.waitForResponse(r => r.url().endsWith(optimizePath) && r.request().postDataJSON().text === original);
  pending.resolve({ text: '甲的迟到建议', modelId, maxTokens: 512, reason: null, usage });
  await (await arrived).finished();
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.equal(await edit.inputValue(), '乙的建议');
  assert.equal(await input.inputValue(), next);
  await second.dialog.getByRole('button', { name: '取消' }).click();
  await switchProject(page, 'alpha');
  assert.equal(await input.inputValue(), original);
  assert.deepEqual(calls().map(r => [r.method, r.path, r.body]), [original, next].map(text =>
    ['POST', optimizePath, { modelId, text, confirmBilling: true }]));
  assert.deepEqual(sends(), []);
});

test('16 · optimization submits text alone, previews the diff and undoes the applied edit with its PNG intact', async t => {
  const original = '看这里';
  const proposal = '看这里，核对行号。';
  const { page, input, requests, sends } = await workbench(t, { respond({ path }) {
    if (path === optimizePath) return { text: proposal, modelId, maxTokens: 512, reason: null, usage };
  } });
  await input.fill('看');
  await pasteImage(input);
  await page.keyboard.insertText('这里');
  const { dialog, generate, apply } = await optimizer(page);
  assert.equal(await dialog.getByLabel('原稿', { exact: true }).inputValue(), original);
  await generate.click();
  const changes = dialog.locator('details').filter({ hasText: '与原稿的差异' });
  await changes.locator('summary').click();
  await changes.locator('ins').waitFor();
  assert.equal(await dialog.locator('ins').textContent(), '，核对行号。');
  assert.match(await dialog.locator('#prompt-optimize-usage').innerText(), /24 tokens/);
  assert.equal(await input.inputValue(), original);
  await apply.click();
  assert.equal(await input.inputValue(), proposal);
  const applied = await fragments(page);
  const undo = page.getByRole('button', { name: '撤销优化', exact: true });
  await undo.click();
  assert.equal(await input.inputValue(), original);
  assert.deepEqual(await fragments(page), ['看', 'sample.png', '这里']);
  assert.equal(await undo.count(), 0);
  assert.deepEqual(requests.filter(r => r.path.startsWith(optimizePath)).map(r => [r.method, r.path, r.body]),
    [['POST', optimizePath, { modelId, text: original, confirmBilling: true }]]);
  assert.deepEqual(sends(), []);
  assert.deepEqual(applied, ['看', 'sample.png', '这里，核对行号。']);
});

test('17 · one click answers only the learning question, even with generic direct replies off', async t => {
  const skip = '跳过，直接执行';
  const turns = [{ id: 'turn-lesson', conversationId: 'alpha', status: 'running', userText: '修复项目测试',
    modelId, startedAt: '2026-12-11T00:00:00.000Z', endedAt: null, usage: null, undone: false,
    blocks: [{ id: 'lesson', kind: 'question', questionId: 'question-1', learning: true,
      question: 'src/main.ts:2 声明了 start。你想先看哪个步骤？', choices: [skip] }] }];
  const { page, input, sends } = await workbench(t, { turns });
  await input.fill('留给下一轮的草稿');
  await pasteImage(input);
  const button = page.getByRole('button', { name: skip, exact: true });
  await page.getByText(/src\/main\.ts:2 声明了 start/).waitFor();
  assert.deepEqual(sends(), []);
  const path = '/api/chat/conversations/alpha/send';
  const sent = page.waitForResponse(r => r.url().endsWith(path));
  await button.click();
  assert.ok((await sent).ok());
  assert.equal(await button.getAttribute('aria-disabled'), 'true');
  assert.equal(await input.inputValue(), '留给下一轮的草稿');
  assert.deepEqual(await fragments(page), ['留给下一轮的草稿', 'sample.png']);
  assert.equal(sends().length, 1);
  const request = sends()[0];
  const { requestId, ...payload } = request.body;
  assert.ok(requestId);
  assert.deepEqual([request.method, request.path, payload], ['POST', path, { questionId: 'question-1', text: skip }]);
});

/** Open project guidance via the permission menu, checking the host-rendered project and preference. */
async function guidance(page, project, enabled, legacy) {
  if (legacy) {
    await page.locator('#btn-settings').click();
    const settings=page.locator('dialog.settings');
    await settings.getByRole('button',{name:'权限',exact:true}).click();
    await settings.getByRole('button',{name:'本项目的授权与学习偏好'}).click();
  } else {
    await page.locator('#btn-composer-tools').click();
    await page.locator('#composer-tools').getByRole('button', {name:'本项目的授权与学习偏好'}).click();
  }
  const dialog = page.getByRole('dialog', { name: '本项目的授权与学习偏好' });
  const toggle = dialog.getByRole('checkbox', { name: /学习问题/ });
  await toggle.waitFor();
  assert.ok((await dialog.locator('p').first().textContent()).endsWith(project));
  assert.equal(await toggle.isChecked(), enabled);
  return dialog;
}

for (const legacy of [true, false]) test('17 · changing learning stays project-scoped in ' + (legacy ? 'permissions' : 'composer tools'), async t => {
  const prefs = new Map([['alpha', true], ['beta', true]]);
  const { page, requests, sends } = await workbench(t, { legacy, respond({ path, body }) {
    if (!path.endsWith('/project-guidance')) return;
    const id = path.split('/').at(-2);
    if (body.action === 'learning') prefs.set(id, body.enabled);
    return { learning: prefs.get(id), routing: 'shadow', grants: [], candidates: [] };
  } });
  const dialog = await guidance(page, 'alpha', true, legacy);
  const changed = page.waitForResponse(r => r.url().endsWith('/alpha/project-guidance') &&
    r.request().postDataJSON().action === 'learning');
  await dialog.getByRole('checkbox').click();
  assert.ok((await changed).ok());
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  await switchProject(page, 'beta');
  const other = await guidance(page, 'beta', true, legacy);
  await other.getByRole('button', { name: '关闭', exact: true }).click();
  await switchProject(page, 'alpha');
  await guidance(page, 'alpha', false, legacy);
  const alpha = '/api/chat/conversations/alpha/project-guidance';
  const beta = '/api/chat/conversations/beta/project-guidance';
  assert.deepEqual(requests.filter(r => r.path.endsWith('/project-guidance')).map(r => [r.method, r.path, r.body]), [
    ['POST', alpha, { action: 'view' }],
    ['POST', alpha, { action: 'learning', enabled: false }],
    ['POST', beta, { action: 'view' }],
    ['POST', alpha, { action: 'view' }],
  ]);
  assert.equal(requests.some(r => r.path === '/api/chat/settings'), false);
  assert.deepEqual(sends(), []);
});
