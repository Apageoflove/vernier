// Exercise the production document, Svelte editor and send path with isolated decoders.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as A from '../../presentation/composer-media.ts';
import * as O from '../../presentation/composer-document.ts';
import { drafts as createDrafts } from '../../presentation/composer-drafts.ts';
import { workbench, mountedEditor } from './next-composer-fixture-dom.mjs';

test('attachment payload preserves a UTF-16 position for every kind without changing legacy shapes', () => {
  const file = { kind: 'file', path: 'README.md' };
  const image = { kind: 'image', name: 'shot.png', mime: 'image/png', dataBase64: 'AA==' };
  const video = { kind: 'video', path: 'v.mp4', name: 'v.mp4', mime: 'video/mp4', sizeBytes: 12, durationSec: 1, frames: [] };
  for (const item of [file, image, video]) {
    for (const textOffset of [0, 3]) {
      assert.deepEqual(A.toPayload({ ...item, id: 'private', textOffset }), { ...item, textOffset });
    }
    for (const textOffset of [undefined, null, -1, 2.5, '0', Infinity, 2 ** 54]) {
      assert.deepEqual(A.toPayload({ ...item, textOffset }), item);
    }
  }
  assert.deepEqual(A.toPayload({ ...image, token: '@图片1' }), { ...image, reference: '@图片1' });
});

test('ordered runs keep equal offsets stable, do not split surrogate pairs, and leave old references alone', () => {
  const a = { id: 'a', textOffset: 3 }, b = { id: 'b', textOffset: 2 }, c = { id: 'c', textOffset: 3 };
  const old = { id: 'd' }, end = { id: 'e', textOffset: 900 };
  const list = [a, b, c, old, end];
  assert.deepEqual(O.runs('甲😀乙', list), ['甲', b, '😀', a, c, '乙', old, end]);
  assert.deepEqual(list, [a, b, c, old, end]);
  assert.equal(b.textOffset, 1);
  assert.equal(end.textOffset, 4);
  assert.equal('textOffset' in old, false);
  assert.deepEqual(O.runs('', []), []);
});

test('typing after a chip and replacing across an anchor preserve the original insertion side', () => {
  const list = [0, 1, 2, 3, 4].map(textOffset => ({ textOffset }));
  // Repeated characters make an unconstrained prefix diff ambiguous.
  O.rebase(list, 'aaaa', 'aaaaa', [1, 1]);
  assert.deepEqual(list.map(a => a.textOffset), [0, 1, 3, 4, 5]);
  O.rebase(list, 'aaaaa', 'a好a', [1, 4]);
  assert.deepEqual(list.map(a => a.textOffset), [0, 1, 1, 2, 3]);
  O.rebase(list, 'a好a', '😀a好a');
  assert.deepEqual(list.map(a => a.textOffset), [0, 3, 3, 4, 5]);
  O.rebase(list, '😀a好a', '😀好a', [3, 3]);
  assert.deepEqual(list.map(a => a.textOffset), [0, 2, 2, 3, 4]);
});

test('undo and redo restore the exact text, caret, positions and completed async media together', () => {
  const {area,editor,Document} = mountedEditor('甲乙',1);
  const waiting = [{ textOffset: 2 }];
  editor.doc.waiting = waiting;
  const item = { kind:'image', id: 'a', status: 'processing', textOffset: 1 };
  editor.doc.replace('', [item]);
  editor.changed();
  area.setSelectionRange(0, 0);
  area.fire('beforeinput');
  area.value = '😀甲乙';
  area.setSelectionRange(2, 2);
  area.fire('input');
  assert.deepEqual([item.textOffset, waiting[0].textOffset], [3, 4]);
  item.status = 'ready';
  assert.equal(area.fire('keydown', { key: 'z', ctrlKey: true, isComposing: true }), true);
  assert.equal(area.fire('keydown', { key: 'z', ctrlKey: true }), false);
  assert.deepEqual([area.value, area.selectionStart, item.textOffset, waiting[0].textOffset], ['甲乙', 0, 1, 2]);
  assert.equal(area.fire('beforeinput', { inputType: 'historyUndo' }), false);
  assert.equal(editor.doc.items.length, 0);
  assert.equal(area.fire('keydown', { key: 'z', metaKey: true, shiftKey: true }), false);
  assert.equal(editor.doc.items[0], item);
  assert.equal(editor.doc.items[0].status, 'ready');
  assert.equal(area.selectionStart, 1);
  editor.doc.checkpoint();
  editor.doc.items.splice(0, 1);
  editor.changed();
  area.fire('keydown', { key: 'z', ctrlKey: true });
  assert.equal(editor.doc.items[0], item);
  editor.reset(new Document());
  assert.equal(area.fire('keydown', { key: 'z', ctrlKey: true }), true, 'no undo across drafts');
});

test('plain typing stays native and IME changes with an attachment undo as one edit', () => {
  const {area,editor} = mountedEditor('x',1);
  area.value = 'xy';
  area.fire('input');
  assert.equal(area.fire('keydown', { key: 'z', ctrlKey: true }), true);
  editor.doc.replace('', [{id:'f',kind:'file',path:'a',status:'ready'}]);
  editor.changed();
  area.setSelectionRange(0, 0);
  area.fire('compositionstart');
  for (const value of ['zxy', 'zhxy', '中xy']) {
    area.value = value;
    area.fire('input', { isComposing: true });
  }
  area.fire('compositionend');
  assert.equal(editor.doc.items[0].textOffset, 3);
  assert.equal(area.fire('keydown', { key: 'z', ctrlKey: true }), false);
  assert.equal(area.value, 'xy');
  assert.equal(editor.doc.items[0].textOffset, 2);
});

/** Minimal synchronous session store, including the real quota failure path. */
function session() {
  const data = new Map();
  return {
    getItem: key => data.get(key) ?? null,
    setItem(key, value) {
      if (this.full) throw new Error('quota');
      data.set(key, value);
    },
    removeItem: key => data.delete(key),
  };
}

test('parked drafts isolate processing media by conversation and restore only a matching text snapshot', () => {
  const store = session();
  const drafts = createDrafts(store);
  const image = { kind: 'image', id: 'one', textOffset: 1, status: 'processing', name: 'a', mime: 'image/png' };
  const list = [image];
  drafts.park('chat-a', '甲乙', list, null, [2, 2]);
  const pending = { entries: [{ textOffset: 0 }] };
  drafts.park('chat-b', '', [], pending, [0, 0]);
  Object.assign(image, { dataBase64: 'AA==', status: 'ready', file: {}, url: 'blob:private' });
  assert.equal(drafts.take('chat-b', '').pending, pending);
  const resumed = drafts.take('chat-a', '甲乙');
  assert.equal(resumed.items, list);
  assert.equal(resumed.items[0].status, 'ready');
  assert.deepEqual(resumed.selection, [2, 2]);
  drafts.park('chat-a', '甲乙', list, null, [1, 1]);
  const disk = createDrafts(store).take('chat-a', '甲乙');
  assert.deepEqual(disk.payload, [{ kind: 'image', textOffset: 1, mime: 'image/png', dataBase64: 'AA==', name: 'a' }]);
  assert.equal(drafts.take('chat-a', '已替换'), null, 'never reattach stale data to another text');
  drafts.park('chat-a', '甲乙', list, null, [1, 1]);
  drafts.clear('chat-a');
  assert.equal(drafts.take('chat-a', '甲乙'), null);
  assert.equal(createDrafts(store).take('chat-a', '甲乙'), null);
});

test('quota failure retains the in-memory draft without exposing an older attachment on reload', () => {
  const store = session(), drafts = createDrafts(store);
  const file = { kind: 'file', status: 'ready', path: 'a', textOffset: 0 };
  drafts.park('draft', '', [file], null, [0, 0]);
  store.full = true;
  drafts.park('draft', '', [{ ...file, path: 'b' }], null, [0, 0]);
  assert.equal(drafts.take('draft', '').items[0].path, 'b');
  assert.equal(createDrafts(store).take('draft', ''), null);
});

const photo = { name: 'cat.png', type: 'image/png', size: 12 };
const decoded = { dataBase64: 'AA==', mime: 'image/png', width: 1, height: 1 };
/** Use clipboard file and item forms simultaneously to check the existing deduplication. */
function paste(area, text = '') {
  return area.fire('paste', { clipboardData: {
    items: [{ kind: 'file', getAsFile: () => photo }], files: [photo], getData: () => text,
  } });
}

test('native paste shows one chip between text runs and never writes a marker to the input', async () => {
  const { H, area, sent, processing, get, chips, drop, submit } = workbench();
  H.composer.setText('甲😀乙');
  area.setSelectionRange(3, 3);
  assert.equal(paste(area), false);
  assert.equal(area.value, '甲😀乙');
  assert.equal(chips().length, 1);
  assert.deepEqual(Array.from(get('attachments').children, el => el.classList.contains('ordered-fragment') ? el.textContent : el.className), ['甲😀', 'att-media att-processing', '乙']);
  area.setSelectionRange(0, 0);
  drop({ type: 'text/plain', name: 'readme', path: 'readme' });
  submit();
  assert.equal(sent.length, 0);
  area.fire('beforeinput');
  area.value = '前甲😀乙';
  area.fire('input');
  processing[0].resolve(decoded);
  await new Promise(setImmediate);
  submit();
  assert.equal(sent[0].text, '前甲😀乙');
  assert.deepEqual(sent[0].attachments.map(a => [a.kind, a.textOffset]), [['file', 0], ['image', 4]]);
  assert.equal(area.value, '');
  assert.equal(chips().length, 0);
});

test('switching modes during processing isolates edits and restores every draft with its own attachments', async () => {
  const { H, area, sent, processing, setMode, drop, submit, chips } = workbench();
  H.composer.setText('编码');
  area.setSelectionRange(1, 1);
  assert.equal(paste(area, '文字'), false, 'the Svelte editor consumes a mixed transfer exactly once');
  assert.equal(area.value, '编文字码');
  area.setSelectionRange(1,3);
  area.fire('beforeinput', {inputType:'deleteContentBackward'});
  area.value='编码';
  area.setSelectionRange(1,1);
  area.fire('input');
  setMode(true);
  H.composer.setText('助手');
  drop({ name: 'file', path: '助手文件' });
  processing[0].resolve(decoded);
  await new Promise(setImmediate);
  assert.equal(area.value, '助手');
  assert.equal(chips().length, 1);
  setMode(false);
  assert.equal(area.value, '编码');
  assert.equal(chips().length, 1);
  submit();
  assert.deepEqual(sent[0].attachments.map(a => [a.kind, a.textOffset]), [['image', 1]]);
  setMode(true);
  assert.equal(area.value, '助手');
  submit();
  assert.deepEqual(sent[1].attachments, [{ kind: 'file', path: '助手文件', textOffset: 2 }]);
});

test('failed or undone background decoding cannot leave a processing chip or corrupt a different draft', async () => {
  const { H, area, setMode, processing, chips, submit, sent } = workbench();
  H.composer.setText('保留');
  paste(area);
  setMode(true);
  H.composer.setText('助手');
  processing[0].reject(new Error('坏图片'));
  await new Promise(setImmediate);
  setMode(false);
  assert.equal(chips().length, 0);
  assert.equal(area.value, '保留');
  paste(area);
  area.fire('keydown', { key: 'z', ctrlKey: true });
  processing[1].resolve(decoded);
  await new Promise(setImmediate);
  assert.equal(chips().length, 0);
  area.fire('keydown', { key: 'y', ctrlKey: true });
  assert.equal(chips().length, 1);
  submit();
  assert.equal(sent[0].attachments[0].dataBase64, 'AA==');
});

test('a background video settles in its own draft and path fallback preserves its old offset', async () => {
  const { H, area, setMode, drop, chips, submit, sent } = workbench();
  let finish;
  H.attach.processVideo = () => new Promise(resolve => { finish = resolve; });
  H.composer.setText('左边');
  area.setSelectionRange(1, 1);
  drop({ name: 'clip.mp4', type: 'video/mp4', path: 'clip.mp4', size: 40 });
  setMode(true);
  finish({ frames: [], poster: null });
  await new Promise(setImmediate);
  assert.equal(chips().length, 0);
  setMode(false);
  submit();
  assert.deepEqual(sent[0].attachments, [{ kind: 'file', path: 'clip.mp4', textOffset: 1 }]);
});

test('a rejected send after navigation restores its own empty-text attachment draft only', async () => {
  const { H, area, setMode, drop, submit, chips } = workbench();
  let reject;
  H.actions.send = () => new Promise((_, fail) => { reject = fail; });
  drop({ name: 'a', path: 'a' });
  submit();
  setMode(true);
  H.composer.setText('新的草稿');
  reject(new Error('离线'));
  await new Promise(setImmediate);
  assert.equal(area.value, '新的草稿');
  setMode(false);
  assert.equal(area.value, '');
  assert.equal(chips().length, 1);
});

test('an inline edit can paste, rebase, undo and drop without routing files to the main textarea', async () => {
  const { H, element, processing, area, chips } = workbench();
  H.composer.setText('原草稿');
  const edit = element('textarea');
  edit.value = '前后';
  edit.setSelectionRange(1, 1);
  const original = { kind: 'file', path: 'old', textOffset: 2 };
  const editor = H.composer.bindInlineEdit(edit, [original]);
  assert.equal(paste(edit), false);
  assert.equal(editor.hasAttachments(), true);
  assert.throws(() => editor.payload(), /处理中/);
  edit.setSelectionRange(0, 0);
  edit.fire('beforeinput');
  edit.value = '😀前后';
  edit.setSelectionRange(2, 2);
  edit.fire('input');
  processing[0].resolve(decoded);
  await new Promise(setImmediate);
  assert.deepEqual(Array.from(editor.payload(), a => [a.kind, a.textOffset]), [['image', 3], ['file', 4]]);
  assert.equal(original.textOffset, 2);
  assert.equal(edit.fire('drop', { dataTransfer: { types: ['Files'], files: [{ name: 'f', path: 'f' }] } }), false);
  assert.deepEqual(Array.from(editor.payload(), a => a.textOffset), [2, 3, 4]);
  edit.fire('keydown', { key: 'z', ctrlKey: true });
  assert.deepEqual(Array.from(editor.payload(), a => a.textOffset), [3, 4]);
  assert.equal(chips().length, 0);
  assert.equal(area.value, '原草稿');
  editor.dispose();
});

test('closing or locking the inline editor prevents late paste callbacks and private media replacement', async () => {
  const { H, element, processing, chips } = workbench();
  const edit = element('textarea');
  const editor = H.composer.bindInlineEdit(edit);
  edit.readOnly = true;
  paste(edit);
  assert.equal(processing.length, 0);
  edit.readOnly = false;
  paste(edit);
  editor.dispose();
  processing[0].resolve(decoded);
  await new Promise(setImmediate);
  assert.equal(chips().length, 0);
  assert.equal(editor.hasAttachments(), false);
  const protectedEdit = element('textarea');
  const locked = H.composer.bindInlineEdit(protectedEdit, [{ kind: 'video', videoRef: 'private' }]);
  paste(protectedEdit);
  assert.equal(processing.length, 1);
  assert.equal(locked.payload(), undefined, 'the host retains ownership of the original private attachment');
});

test('the visible chip tracks the native caret even after a multiline prefix and never steals input focus', () => {
  const { H, get, area, drop, chips } = workbench();
  H.composer.setText('一行\n😀\n另一行');
  area.setSelectionRange(5, 5);
  drop({ name: 'f', path: 'f' });
  const chip = chips()[0];
  assert.equal(chip.getAttribute('data-text-offset'), '5');
  assert.equal(chip.getAttribute('aria-current'), 'location');
  assert.equal(area.value.slice(0, Number(chip.dataset.textOffset)), '一行\n😀');
  assert.equal(O.runs(area.value,[{textOffset:Number(chip.dataset.textOffset)}])[0], '一行\n😀');
  assert.equal(get('attachments').querySelector('.ordered-fragment'), null);
  assert.equal(area.ownerDocument.activeElement, area);
  area.setSelectionRange(2, 2);
  area.fire('selectionchange');
  assert.equal(chip.getAttribute('aria-current'), 'false');
  area.setSelectionRange(5, 5);
  area.fire('selectionchange');
  assert.equal(chip.getAttribute('aria-current'), 'location');
  assert.equal(area.value, '一行\n😀\n另一行');
});

test('a batch drop undoes once, restores the entire list, and honors IME and mode locks', () => {
  const { area, H, chips, sent, drop } = workbench();
  H.composer.setText('保留文字');
  drop({ name: 'a', path: 'a' }, { name: 'b', path: 'b' });
  assert.equal(chips().length, 2);
  area.fire('keydown', { key: 'z', ctrlKey: true });
  assert.equal(chips().length, 0);
  assert.equal(area.value, '保留文字');
  area.fire('keydown', { key: 'z', ctrlKey: true, shiftKey: true });
  assert.equal(chips().length, 2);
  area.fire('compositionstart');
  area.fire('keydown', { key: 'Enter' });
  area.fire('compositionend');
  area.fire('keydown', { key: 'Enter', keyCode: 229 });
  assert.equal(sent.length, 0);
  H.automation = { isActive: () => true };
  drop({ name: 'c', path: 'c' });
  assert.equal(chips().length, 2);
});

test('browsing text history and returning must not collapse draft anchors', () => {
  const { area, H, drop, submit, sent } = workbench();
  H.state.turns = [{ id: 'previous', userText: '旧' }];
  H.composer.setText('左侧右侧');
  area.setSelectionRange(2, 2);
  drop({ path: 'file', name: 'file' });
  area.setSelectionRange(0, 0);
  area.fire('keydown', { key: 'ArrowUp' });
  assert.equal(area.value, '旧');
  area.fire('keydown', { key: 'ArrowDown' });
  assert.equal(area.value, '左侧右侧');
  submit();
  assert.equal(sent[0].attachments[0].textOffset, 2);
});

test('a session reload recovers ready media and caret, then a successful send clears both keys', async () => {
  const store = session(), first = workbench(store);
  first.H.composer.setText('左😀右');
  first.area.setSelectionRange(3, 3);
  paste(first.area);
  first.processing[0].resolve(decoded);
  await new Promise(setImmediate);
  first.window.dispatchEvent(new first.window.Event('pagehide'));
  const second = workbench(store);
  assert.equal(second.area.value, '左😀右');
  assert.equal(second.area.selectionStart, 3);
  assert.equal(second.chips().length, 1);
  second.submit();
  assert.equal(second.sent[0].attachments[0].textOffset, 3);
  const third = workbench(store);
  assert.equal(third.area.value, '');
  assert.equal(third.chips().length, 0);
});

test('replacing a selection that shares a suffix does not keep an anchor inside deleted text', () => {
  const items = [{ textOffset: 2 }, { textOffset: 3 }];
  O.rebase(items, 'abc!', 'xc!', [0, 3]);
  assert.deepEqual(items.map(a => a.textOffset), [0, 2]);
});

test('editing an out-of-order saved message aligns the returned payload with the visible chip order', () => {
  const { H, element } = workbench();
  const edit = element('textarea');
  edit.value = '左右';
  const original = [
    { kind: 'file', path: 'later', textOffset: 2 },
    { kind: 'file', path: 'earlier', textOffset: 0 },
  ];
  const editor = H.composer.bindInlineEdit(edit, original);
  assert.deepEqual(Array.from(editor.payload(), a => a.path), ['earlier', 'later']);
  assert.deepEqual(original.map(a => a.path), ['later', 'earlier']);
});

test('a late completion while another draft is open survives a subsequent page reload', async () => {
  const store = session(), first = workbench(store);
  first.H.composer.setText('编码');
  paste(first.area);
  first.setMode(true);
  first.processing[0].resolve(decoded);
  await new Promise(setImmediate);
  first.window.dispatchEvent(new first.window.Event('pagehide'));
  const second = workbench(store);
  assert.equal(second.area.value, '编码');
  assert.equal(second.chips().length, 1);
  second.submit();
  assert.equal(second.sent[0].attachments[0].textOffset, 2);
});
