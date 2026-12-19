/** Exercise both caret representations and actual drag coordinates against the offline Chromium workbench. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { workbench } from './alignment-ui-fixture.mjs';

/** Paste a decodable image at the current caret without using the OS clipboard. */
async function paste(page, name) {
  const handled = await page.evaluate(async name => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 6;
    const png = await new Promise(done => canvas.toBlob(done, 'image/png'));
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([png], name, { type: 'image/png' }));
    return !document.activeElement.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
  }, name);
  assert.equal(handled, true);
  await page.locator('#attachments .att-media:not(.att-processing)').filter({ has: page.getByRole('button', { name: '移除 ' + name }) }).waitFor();
}

/** Use Chromium's file drag pipeline so selectionchange need not run before the drop. */
async function drop(client, file, point) {
  const data = { items: [], files: [file], dragOperationsMask: 1 };
  for (const type of ['dragEnter', 'dragOver', 'drop']) {
    await client.send('Input.dispatchDragEvent', { type, ...point, data });
  }
}

/** Observe real DOM order and the outgoing anchors, never any object URLs or image bytes. */
function parts(page) {
  return page.locator('#attachments > *').evaluateAll(nodes => nodes.map(node => node.hasAttribute('data-att-id')
    ? [node.querySelector('button').getAttribute('aria-label').slice(3), Number(node.dataset.textOffset)] : node.textContent));
}

test('Home via the native input keeps its caret through a file drop over the composer margin', async t => {
  const { page, input, dragFile } = await workbench(t);
  const client = await page.context().newCDPSession(page);
  await input.click();
  await page.keyboard.insertText('看');
  await paste(page, 'pasted.png');
  await page.keyboard.insertText('这里');
  await page.evaluate(() => {
    const area = document.querySelector('#input'), box = document.querySelector('#attachments');
    document.addEventListener('keyup', () => {
      const sel = getSelection();
      window.homeCaret = [document.activeElement === box, sel.focusNode === box.firstChild.firstChild,
        sel.focusOffset, area.selectionStart, area.selectionEnd];
    }, { once: true });
  });
  await input.press('Home');
  const rect = await input.boundingBox();
  await drop(client, dragFile, { x: rect.x + 10, y: rect.y + 10 });
  await page.locator('#attachments .att-media:not(.att-processing)').nth(1).waitFor();
  assert.deepEqual(await parts(page), [['favicon-32.png', 0], '看', ['pasted.png', 1], '这里']);
  assert.deepEqual(await page.evaluate(() => window.homeCaret), [true, true, 0, 0, 0]);
  assert.equal(await input.evaluate(el => el.selectionStart), 0);
});

test('a margin drop uses the new browser range even before the queued selectionchange', async t => {
  const { page, input } = await workbench(t);
  await input.fill('前面');
  await paste(page, 'old.png');
  await page.keyboard.insertText('后面');
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    const png = await new Promise(done => canvas.toBlob(done, 'image/png'));
    const dataTransfer = new DataTransfer();
    for (const name of ['a.png', 'b.png']) dataTransfer.items.add(new File([png], name, { type: 'image/png' }));
    const box = document.querySelector('#attachments'), form = document.querySelector('#composer');
    const bounds = form.getBoundingClientRect();
    getSelection().collapse(box.firstChild.firstChild, 1);
    form.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer,
      clientX: bounds.left + 1, clientY: bounds.top + 1 }));
  });
  await page.locator('#attachments .att-media:not(.att-processing)').nth(2).waitFor();
  const expected = ['前', ['a.png', 1], ['b.png', 1], '面', ['old.png', 2], '后面'];
  assert.deepEqual(await parts(page), expected);
  await input.press('Control+z');
  assert.deepEqual(await parts(page), ['前面', ['old.png', 2], '后面']);
  assert.equal(await input.evaluate(el => el.selectionStart), 1);
  await input.press('Control+y');
  assert.deepEqual(await parts(page), expected);
  await page.keyboard.insertText('续');
  assert.deepEqual(await parts(page), ['前', ['a.png', 1], ['b.png', 1], '续面', ['old.png', 3], '后面']);
});

test('blank space in the editable box keeps a newer native selection instead of snapping to the last glyph', async t => {
  const { page, input, dragFile } = await workbench(t);
  await input.fill('第一段');
  await paste(page, 'old.png');
  await page.keyboard.insertText('第二段');
  const client = await page.context().newCDPSession(page);
  const position = await input.evaluate(area => {
    area.setSelectionRange(1, 1);
    const rect = document.querySelector('#attachments').getBoundingClientRect();
    return { x: rect.right - 8, y: rect.top + rect.height / 2 };
  });
  await drop(client, dragFile, position);
  await page.locator('#attachments .att-media:not(.att-processing)').nth(1).waitFor();
  assert.deepEqual(await parts(page), ['第', ['favicon-32.png', 1], '一段', ['old.png', 3], '第二段']);
});

test('a point on either half of an image chooses that side among equal-offset neighbours', async t => {
  const { page, input, dragFile } = await workbench(t);
  const client = await page.context().newCDPSession(page);
  await input.fill('甲🙂');
  await paste(page, 'left.png');
  await paste(page, 'right.png');
  await page.keyboard.insertText('乙');
  const original = ['甲🙂', ['left.png', 3], ['right.png', 3], '乙'];
  for (const after of [false, true]) {
    await input.press('Home');
    const chip = await page.locator('#attachments .att-media').nth(1).boundingBox();
    const point = { x: chip.x + chip.width * (after ? 0.75 : 0.25), y: chip.y + chip.height * 0.65 };
    await drop(client, dragFile, point);
    await page.locator('#attachments .att-media:not(.att-processing)').nth(2).waitFor();
    const expected = original.slice();
    expected.splice(after ? 3 : 2, 0, ['favicon-32.png', 3]);
    assert.deepEqual(await parts(page), expected, after ? 'right side' : 'left side');
    assert.equal(await input.evaluate(el => el.selectionStart), 3);
    await input.press('Control+z');
    assert.deepEqual(await parts(page), original);
  }
});
