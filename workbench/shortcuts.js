/* Global keyboard shortcuts and the Ctrl+K quick switcher. */
(() => {
  'use strict';
  const H = window.H, h = H.h, S = H.state, fmt = H.fmt, icon = H.icon;

  function init() { document.addEventListener('keydown', onKey); }

  function onKey(e) {
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || H.composer.ownsImeKey(e)) return;
    const ctrl = e.ctrlKey || e.metaKey;
    const automation = H.automation?.isActive();
    const dialogOpen = !!document.querySelector('dialog[open]');
    if (e.key === 'Escape') {
      if (document.querySelector(':popover-open')) return;
      if (H.closeTop()) { e.preventDefault(); return; }
      if (dialogOpen) return;
      if (H.layout.closeNarrowLeft()) { e.preventDefault(); return; }
      if (!automation && !H.assistant?.lockedReason(H.current()) && H.running() && H.composer.isEmpty()) { e.preventDefault(); void H.actions.abort(); }
      return;
    }
    if (!ctrl) return;
    // Windows reports AltGr as Ctrl+Alt. Only the explicit Ctrl+Alt+B combination is honored, and only when it
    // still produces "b"; every other Ctrl shortcut requires Alt to be up so AltGr characters keep typing.
    if (e.altKey) {
      if (e.code === 'KeyB' && e.key.toLowerCase() === 'b' && !e.shiftKey && !dialogOpen && !automation) { e.preventDefault(); H.layout.toggleRight(); }
      return;
    }
    const k = e.key.toLowerCase();
    if (k === ',') { e.preventDefault(); if (H.settings.isOpen()) H.settings.close(); else if (!dialogOpen) H.settings.open(); return; }
    if (dialogOpen || e.shiftKey) return;
    switch (k) {
      case 'n': e.preventDefault(); H.actions.newChat(); break;
      case 'k': e.preventDefault(); openSwitcher(); break;
      case 'b': e.preventDefault(); H.layout.toggleLeft(); break;
      case 'm':
        if (!automation) { e.preventDefault(); H.composer.openModelPicker(); }
        break;
      default: break;
    }
  }

  function openSwitcher() {
    if (document.querySelector('dialog.switcher')) return;
    const input = h('input', { class: 'switch-input', type: 'search', placeholder: '搜索对话标题或内容', 'aria-label': '搜索对话', autocomplete: 'off', spellcheck: 'false' });
    const list = h('div', { class: 'switch-list', role: 'listbox', 'aria-label': '对话' });
    const d = h('dialog', { class: 'switcher', 'aria-label': '快速切换' }, h('div', { class: 'switch-search' }, icon('search'), input, h('kbd', { text: 'Esc' })), list);
    let items = [], index = 0, hits = [], timer = 0, seq = 0;
    const done = () => { clearTimeout(timer); if (d.open) d.close(); d.remove(); };
    function draw() {
      const q = input.value.trim().toLowerCase();
      const convs = [...S.convs.values()].filter(c => !q || String(c.title || '').toLowerCase().includes(q) || String(c.project || '').toLowerCase().includes(q))
        .sort((a, b) => Number(a.archived) - Number(b.archived) || String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0, 30);
      items = [];
      if (!q) items.push({ kind: 'new' });
      for (const c of convs) items.push({ kind: 'conv', c });
      for (const hit of hits) items.push({ kind: 'hit', hit });
      index = Math.min(index, Math.max(0, items.length - 1));
      list.replaceChildren();
      let hitHeader = false;
      items.forEach((it, i) => {
        if (it.kind === 'hit' && !hitHeader) { hitHeader = true; list.append(h('div', { class: 'switch-group', text: '消息内容' })); }
        let row;
        if (it.kind === 'new') row = h('div', { class: 'switch-row' }, icon('edit'), h('span', { class: 'switch-title', text: '新对话' }), h('kbd', { text: 'Ctrl N' }));
        else if (it.kind === 'conv') row = h('div', { class: 'switch-row' }, icon('message'), h('span', { class: 'switch-title', text: it.c.title || '新对话' }), h('span', { class: 'switch-sub', text: fmt.base(it.c.project) }), h('span', { class: 'switch-sub', text: fmt.rel(it.c.updatedAt) }));
        else row = h('div', { class: 'switch-row hit' }, icon('search'), h('span', { class: 'switch-title', text: it.hit.title || '对话' }), h('span', { class: 'switch-snippet', text: String(it.hit.snippet || '').replace(/<[^>]*>/g, '') }));
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', String(i === index));
        row.classList.toggle('active', i === index);
        row.addEventListener('mousedown', e => e.preventDefault());
        row.addEventListener('click', () => go(i));
        row.addEventListener('mousemove', () => { if (index !== i) { index = i; mark(); } });
        list.append(row);
      });
      if (!items.length) list.append(h('div', { class: 'pop-empty', text: '没有匹配的对话' }));
    }
    function mark() {
      [...list.querySelectorAll('.switch-row')].forEach((r, i) => { r.classList.toggle('active', i === index); r.setAttribute('aria-selected', String(i === index)); });
      list.querySelector('.switch-row.active')?.scrollIntoView({ block: 'nearest' });
    }
    function go(i) {
      const it = items[i];
      if (!it) return;
      done();
      if (it.kind === 'new') H.actions.newChat();
      else if (it.kind === 'conv') H.actions.open(it.c.id);
      else H.actions.open(it.hit.conversationId, { turnId: it.hit.turnId });
    }
    input.addEventListener('input', () => {
      index = 0; hits = []; draw();
      clearTimeout(timer);
      const q = input.value.trim();
      if (q.length < 2) return;
      const mine = ++seq;
      timer = setTimeout(async () => {
        try { const r = await H.api.search(q); if (mine === seq && d.isConnected) { hits = (r.hits || []).slice(0, 20); draw(); } } catch { /* local results only */ }
      }, 200);
    });
    input.addEventListener('keydown', e => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); index = Math.min(items.length - 1, index + 1); mark(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); index = Math.max(0, index - 1); mark(); }
      else if (e.key === 'Enter') { e.preventDefault(); go(index); }
    });
    d.addEventListener('cancel', e => { e.preventDefault(); done(); H.composer.focus(); });
    d.addEventListener('click', e => { if (e.target === d) done(); });
    document.body.append(d);
    d.showModal();
    draw();
    input.focus();
  }

  H.shortcuts = { init, openSwitcher };
})();
