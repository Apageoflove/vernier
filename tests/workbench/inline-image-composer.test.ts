// Exercise the actual offline Workbench DOM, browser selection and wire format without the system clipboard.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const { workbench, modelId } = await import(new URL('./alignment-ui-fixture.mjs', import.meta.url).href);
const root = process.env.HARNESS_DATA_ROOT;
assert.ok(root && /^E:[\\/]/i.test(root), 'isolated E: test data root required');
const tmp = join(root, 'tmp');
mkdirSync(tmp, { recursive: true });
for (const key of ['HARNESS_TEST_TMP', 'TEMP', 'TMP', 'TMPDIR']) process.env[key] = tmp;
const editor = '#attachments[contenteditable="true"]';

/** Create a real decodable image in Chromium and dispatch a browser clipboard event. */
async function paste(page: any, name: string, text = '') {
  const handled = await page.evaluate(async ({ name, text }: { name: string; text: string }) => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 8;
    const png = await new Promise<Blob | null>(done => canvas.toBlob(done, 'image/png'));
    const data = new DataTransfer();
    data.items.add(new File([png!], name, { type: 'image/png' }));
    if (text) data.setData('text/plain', text);
    return !document.activeElement!.dispatchEvent(new ClipboardEvent('paste',
      { bubbles: true, cancelable: true, clipboardData: data }));
  }, { name, text });
  assert.equal(handled, true);
}

/** Chips and text must be siblings in one visibly editable surface. */
async function content(page: any) {
  return page.locator('#attachments').evaluate((el: HTMLElement) =>
    Array.from(el.childNodes, node => node instanceof HTMLElement && node.hasAttribute('data-att-id')
      ? node.querySelector('button')!.getAttribute('aria-label')!.replace(/^移除 /, '') : node.textContent));
}

test('inline editing preserves adjacent image order, selection side, keyboard deletion and history', async t => {
  const { page, input, sends } = await workbench(t);
  await input.fill('甲😀乙');
  await input.press('ArrowLeft');
  await paste(page, 'one.png');
  assert.equal(await page.locator(editor).count(), 1, 'the chip must be inside an actual contenteditable textbox');
  assert.ok(await page.locator(editor).isVisible());
  assert.equal(await page.locator(editor).getAttribute('role'), 'textbox');
  assert.equal(await page.locator(editor).evaluate((e: HTMLElement) => e === document.activeElement), true);
  await paste(page, 'two.png');
  await page.locator('#attachments .att-processing').waitFor({ state: 'detached' });
  const images = page.locator(editor + ' [data-att-id][contenteditable="false"]');
  assert.equal(await images.count(), 2);
  assert.deepEqual(await content(page), ['甲😀', 'one.png', 'two.png', '乙']);
  await page.keyboard.press('Shift+ArrowLeft');
  assert.equal(await page.evaluate(() => getSelection()!.isCollapsed), false);
  await page.keyboard.press('Delete');
  assert.deepEqual(await content(page), ['甲😀', 'one.png', '乙']);
  await page.keyboard.press('Control+z');
  assert.deepEqual(await content(page), ['甲😀', 'one.png', 'two.png', '乙']);
  await page.keyboard.press('Control+y');
  assert.deepEqual(await content(page), ['甲😀', 'one.png', '乙']);
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.insertText('前');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.insertText('后');
  assert.deepEqual(await content(page), ['甲😀前', 'one.png', '后乙']);
  assert.equal(await input.inputValue(), '甲😀前后乙');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => !(document.querySelector('#input') as HTMLTextAreaElement).value);
  assert.equal(sends().length, 1);
  assert.equal(sends()[0].body.text, '甲😀前后乙');
  assert.equal(sends()[0].body.attachments[0].textOffset, 4);
});

test('IME preedit mirrors text without redrawing the image, submitting or losing the insertion side', async t => {
  const { page, input, sends } = await workbench(t);
  await input.fill('左');
  await paste(page, 'ime.png');
  await page.locator('.inline-composer .att-media:not(.att-processing)').waitFor();
  await page.keyboard.press('ArrowLeft');
  await page.evaluate(() => { (window as any).originalChip = document.querySelector('#attachments [data-att-id]'); });
  const session = await page.context().newCDPSession(page);
  await session.send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 });
  assert.equal(await input.inputValue(), '左zhong');
  await session.send('Input.imeSetComposition', { text: '中', selectionStart: 1, selectionEnd: 1 });
  assert.equal(await page.evaluate(() => (window as any).originalChip === document.querySelector('#attachments [data-att-id]')), true);
  await session.send('Input.insertText', { text: '中' });
  assert.equal(await input.inputValue(), '左中');
  assert.deepEqual(await content(page), ['左中', 'ime.png']);
  await page.keyboard.press('Control+z');
  assert.deepEqual(await content(page), ['左', 'ime.png']);
  await page.keyboard.press('Control+Shift+z');
  assert.deepEqual(await content(page), ['左中', 'ime.png']);
  assert.equal(sends().length, 0);
});

test('keyboard selection highlights only the chosen photo and leaves no duplicate text above a file-only draft', async t => {
  const { page, input } = await workbench(t);
  await page.evaluate(() => { (window as any).harnessDesktop = { getPathForFile: (f: File) => 'F:/fixture/' + f.name }; });
  await input.fill('文字');
  await paste(page, 'one.png');
  await paste(page, 'two.png');
  await page.locator('#attachments .att-media:not(.att-processing)').nth(1).waitFor();
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Shift+ArrowLeft');
  const selected = page.locator('#attachments [data-att-id][data-selected]');
  assert.equal(await selected.count(), 1);
  assert.match(await selected.getAttribute('aria-label'), /one\.png/);
  assert.equal(await selected.evaluate((el: HTMLElement) => getComputedStyle(el).outlineStyle), 'solid');
  await page.keyboard.press('Delete');
  await page.locator('#file-input').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('note') });
  await page.locator('#attachments .att-media .att-x').evaluate((b: HTMLButtonElement) => b.click());
  assert.equal(await page.locator(editor).count(), 0);
  assert.equal(await page.locator('#attachments .ordered-fragment').count(), 0);
  assert.equal(await input.inputValue(), '文字');
  assert.ok(await input.isVisible());
});

test('editing an earlier message reuses atomic image editing without touching the live draft', async t => {
  const { page, input } = await workbench(t);
  await input.fill('保留新草稿');
  await page.evaluate(() => {
    const form = document.createElement('div');
    form.className = 'inline-edit';
    const field = document.createElement('textarea');
    field.value = '甲😀乙';
    form.append(field);
    document.body.append(form);
    const dataBase64 = document.createElement('canvas').toDataURL().split(',')[1];
    (window as any).oldEditor = (window as any).H.composer.bindInlineEdit(field, [
      { kind: 'image', name: 'old.png', mime: 'image/png', dataBase64, textOffset: 3 },
    ]);
    field.focus();
  });
  const editable = page.locator('.inline-edit [contenteditable="true"]');
  assert.equal(await editable.count(), 1);
  await page.keyboard.press('Home');
  await page.keyboard.insertText('开');
  await paste(page, 'insert.png');
  await page.waitForFunction(() => document.querySelector('.inline-edit .att-chip')?.textContent === 'insert.png');
  assert.deepEqual(await page.evaluate(() => (window as any).oldEditor.payload().map((a: any) => [a.name, a.textOffset])),
    [['insert.png', 1], ['old.png', 4]]);
  await page.keyboard.press('Control+z');
  assert.deepEqual(await page.evaluate(() => (window as any).oldEditor.payload().map((a: any) => a.name)), ['old.png']);
  await page.evaluate(() => (window as any).oldEditor.dispose());
  assert.equal(await editable.count(), 0);
  assert.equal(await input.inputValue(), '保留新草稿');
});

test('IME switch during preedit commits to the outgoing draft only and clears every old chip', async t => {
  const { page, input } = await workbench(t);
  await input.fill('甲');
  await paste(page, 'before-switch.png');
  await page.keyboard.insertText('乙');
  const session = await page.context().newCDPSession(page);
  await session.send('Input.imeSetComposition', { text: '今', selectionStart: 1, selectionEnd: 1 });
  await page.evaluate(() => (window as any).H.composer.loadDraft('beta'));
  assert.equal(await input.inputValue(), '');
  assert.equal(await page.locator('#attachments [data-att-id]').count(), 0);
  await page.evaluate(() => (window as any).H.composer.focus());
  await page.keyboard.insertText('新稿');
  assert.equal(await input.inputValue(), '新稿');
  await page.evaluate(() => (window as any).H.composer.loadDraft('alpha'));
  assert.deepEqual(await content(page), ['甲', 'before-switch.png', '乙今']);
  await page.evaluate(() => (window as any).H.composer.loadDraft('beta'));
  assert.equal(await input.inputValue(), '新稿');
});

test('drop uses the pointer rather than the old caret in both text and inline modes', async t => {
  const { page, input, dragFile } = await workbench(t);
  await input.fill('abcdef');
  const client = await page.context().newCDPSession(page);
  const rect = await input.boundingBox();
  const data = { items: [], files: [dragFile], dragOperationsMask: 1 };
  for (const type of ['dragEnter', 'dragOver', 'drop']) {
    await client.send('Input.dispatchDragEvent', { type, data, x: rect.x + 1, y: rect.y + 8 });
  }
  await page.locator('#attachments .att-media:not(.att-processing)').waitFor();
  assert.deepEqual(await content(page), ['favicon-32.png', 'abcdef']);
  await page.keyboard.press('End');
  const position = await page.locator(editor + ' .ordered-fragment').evaluate((el: HTMLElement) => {
    const range = document.createRange();
    range.setStart(el.firstChild!, 2);
    range.collapse(true);
    const { left, top, height } = range.getBoundingClientRect();
    return { x: left, y: top + height / 2 };
  });
  for (const type of ['dragEnter', 'dragOver', 'drop']) {
    await client.send('Input.dispatchDragEvent', { type, data, ...position });
  }
  assert.deepEqual(await content(page), ['favicon-32.png', 'ab', 'favicon-32.png', 'cdef']);
  await page.keyboard.press('Control+z');
  assert.deepEqual(await content(page), ['favicon-32.png', 'abcdef']);
});

test('mixed clipboard is one undo step, never imports HTML and replaces a whole selected photo', async t => {
  const { page, input } = await workbench(t);
  await input.fill('前');
  await paste(page, 'first.png');
  await page.keyboard.insertText('后');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Shift+ArrowLeft');
  await paste(page, 'second.png', '<b>文字</b>');
  assert.deepEqual(await content(page), ['前<b>文字</b>', 'second.png', '后']);
  assert.equal(await page.locator('#attachments b').count(), 0);
  await page.keyboard.press('Control+z');
  assert.deepEqual(await content(page), ['前', 'first.png', '后']);
  await page.keyboard.press('Control+y');
  assert.deepEqual(await content(page), ['前<b>文字</b>', 'second.png', '后']);
});

test('failed send, conversation switch and reload preserve the side between equal UTF-16 offsets', async t => {
  const { page, input } = await workbench(t);
  await input.fill('🙂');
  await paste(page, 'one.png');
  await paste(page, 'two.png');
  await page.locator('#attachments .att-media:not(.att-processing)').nth(1).waitFor();
  await page.keyboard.press('ArrowLeft');
  await page.route('**/alpha/send', (route: any) => route.fulfill({ status: 500, json: { error: 'offline' } }));
  await page.locator('#btn-send').click();
  await page.locator('#attachments .att-media').nth(1).waitFor();
  await page.evaluate(() => (window as any).H.composer.focus());
  await page.keyboard.insertText('退');
  assert.deepEqual(await content(page), ['🙂', 'one.png', '退', 'two.png']);
  await page.keyboard.press('Control+z');
  await page.locator('.conv[data-id="beta"]').click();
  await page.locator('.conv[data-id="beta"][aria-current="page"]').waitFor();
  await page.locator('.conv[data-id="alpha"]').click();
  await page.locator('#attachments .att-media').nth(1).waitFor();
  await page.waitForFunction(() => document.activeElement?.id === 'attachments');
  await page.keyboard.insertText('回');
  assert.deepEqual(await content(page), ['🙂', 'one.png', '回', 'two.png']);
  await page.keyboard.press('Control+z');
  await page.reload();
  await page.locator('#attachments .att-media').nth(1).waitFor();
  await page.evaluate(() => (window as any).H.composer.focus());
  await page.keyboard.insertText('重');
  assert.deepEqual(await content(page), ['🙂', 'one.png', '重', 'two.png']);
});

test('undo optimization after a full rewrite restores the original anchors and caret', async t => {
  const { page, input } = await workbench(t, { respond({ path }: { path: string }) {
    if (path === '/api/chat/prompt-optimize') return { text: '重新表述', modelId, maxTokens: 512, reason: null };
  } });
  await input.fill('原稿');
  await input.press('ArrowLeft');
  await paste(page, 'keep.png');
  await page.locator('#attachments .att-media:not(.att-processing)').waitFor();
  await page.keyboard.press('ArrowLeft');
  await page.getByRole('button', { name: '优化草稿', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '优化草稿' });
  await dialog.getByRole('combobox',{name:'优化模型'}).click();
  await dialog.getByRole('option',{name:new RegExp(modelId)}).click();
  await dialog.getByRole('button', { name: '生成建议', exact:true }).click();
  await dialog.getByRole('button', { name: '应用到草稿' }).click();
  assert.equal(await input.inputValue(), '重新表述');
  await page.getByRole('button', { name: '撤销优化' }).click();
  assert.deepEqual(await content(page), ['原', 'keep.png', '稿']);
  await page.keyboard.insertText('始');
  assert.deepEqual(await content(page), ['原始', 'keep.png', '稿']);
});

test('clipboard files and plain text enter the native draft together, with no rich HTML or stale selection', async t => {
  const { page, input } = await workbench(t);
  await input.fill('粘贴');
  await input.press('ArrowLeft');
  await paste(page, 'p.png', '第一行\r\n第二行');
  assert.equal(await input.inputValue(), '粘第一行\n第二行贴');
  assert.deepEqual(await content(page), ['粘第一行\n第二行', 'p.png', '贴']);
  await page.keyboard.press('Control+z');
  assert.equal(await input.inputValue(), '粘贴');
  assert.equal(await page.locator(editor).count(), 0);
  await page.keyboard.press('Control+y');
  assert.deepEqual(await content(page), ['粘第一行\n第二行', 'p.png', '贴']);
  await page.keyboard.press('Control+a');
  await page.keyboard.press('Backspace');
  assert.equal(await input.inputValue(), '');
  assert.equal(await page.locator('#attachments [data-att-id]').count(), 0);
  await page.keyboard.press('Control+z');
  assert.deepEqual(await content(page), ['粘第一行\n第二行', 'p.png', '贴']);
});

test('keyboard preview and Escape preserve the photo, read-only mode rejects removal and Enter', async t => {
  const { page, input, sends } = await workbench(t);
  await input.fill('查看');
  await paste(page, 'inspect.png');
  const image = page.locator('#attachments .att-media:not(.att-processing)');
  await image.waitFor();
  await page.keyboard.press('Shift+ArrowLeft');
  await page.keyboard.press('Enter');
  assert.equal(sends().length, 0);
  await page.getByRole('dialog', { name: '附件预览' }).locator('img').first().waitFor();
  await page.keyboard.press('Escape');
  await image.waitFor();
  await input.evaluate((el: HTMLTextAreaElement) => { el.disabled = true; });
  assert.equal(await page.locator('#attachments').getAttribute('contenteditable'), 'false');
  await image.press('Delete');
  await page.locator('#attachments .att-x').evaluate((button: HTMLButtonElement) => button.click());
  assert.equal(await image.count(), 1);
  assert.equal(sends().length, 0);
});
