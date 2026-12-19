'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildContextMenuTemplate } = require('../context-menu');

const labels = (t) => t.map((i) => (i.type === 'separator' ? '-' : i.label));

test('editable fields get the full edit menu with enabled flags taken from editFlags', () => {
  const t = buildContextMenuTemplate({ isEditable: true, editFlags: { canUndo: true, canRedo: false, canCut: false, canCopy: true, canPaste: true, canSelectAll: true } });
  assert.deepEqual(labels(t), ['撤销', '重做', '-', '剪切', '复制', '粘贴', '粘贴为纯文本', '-', '全选']);
  const by = Object.fromEntries(t.filter((i) => i.label).map((i) => [i.label, i]));
  assert.equal(by['撤销'].role, 'undo'); assert.equal(by['撤销'].enabled, true);
  assert.equal(by['重做'].role, 'redo'); assert.equal(by['重做'].enabled, false);
  assert.equal(by['剪切'].role, 'cut'); assert.equal(by['剪切'].enabled, false);
  assert.equal(by['复制'].role, 'copy'); assert.equal(by['复制'].enabled, true);
  assert.equal(by['粘贴'].role, 'paste');
  assert.equal(by['粘贴为纯文本'].role, 'pasteAndMatchStyle'); assert.equal(by['粘贴为纯文本'].enabled, true);
  assert.equal(by['全选'].role, 'selectAll'); assert.equal(by['全选'].enabled, true);
});

test('paste stays enabled when the clipboard holds only an image (canPaste false)', () => {
  const t = buildContextMenuTemplate({ isEditable: true, editFlags: { canPaste: false } });
  assert.equal(t.find((i) => i.role === 'paste').enabled, true);
  assert.equal(t.find((i) => i.role === 'pasteAndMatchStyle').enabled, false);
  assert.ok(t.filter((i) => i.role && i.role !== 'paste').every((i) => i.enabled === false));
});

test('read-only text with a selection only offers copy', () => {
  assert.deepEqual(buildContextMenuTemplate({ isEditable: false, selectionText: ' hello ', editFlags: { canCopy: true } }), [{ label: '复制', role: 'copy', enabled: true }]);
});

test('no menu without an editable field or a selection', () => {
  assert.deepEqual(buildContextMenuTemplate({ isEditable: false, selectionText: '   ', editFlags: {} }), []);
  assert.deepEqual(buildContextMenuTemplate({}), []);
  assert.deepEqual(buildContextMenuTemplate(undefined), []);
});
