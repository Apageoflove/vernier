'use strict';
/* Native right-click menu for the workbench window; every item is an Electron role so it behaves like the keyboard shortcut. */

function buildContextMenuTemplate(params) {
  const p = params || {};
  const f = p.editFlags || {};
  if (p.isEditable) {
    return [
      { label: '撤销', role: 'undo', enabled: !!f.canUndo },
      { label: '重做', role: 'redo', enabled: !!f.canRedo },
      { type: 'separator' },
      { label: '剪切', role: 'cut', enabled: !!f.canCut },
      { label: '复制', role: 'copy', enabled: !!f.canCopy },
      // Chromium may report canPaste=false when the clipboard holds only a bitmap; paste stays enabled so a copied screenshot can still be attached.
      { label: '粘贴', role: 'paste', enabled: true },
      { label: '粘贴为纯文本', role: 'pasteAndMatchStyle', enabled: !!f.canPaste },
      { type: 'separator' },
      { label: '全选', role: 'selectAll', enabled: !!f.canSelectAll },
    ];
  }
  if (String(p.selectionText || '').trim()) return [{ label: '复制', role: 'copy', enabled: !!f.canCopy }];
  return [];
}

module.exports = { buildContextMenuTemplate };
