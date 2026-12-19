/* Projects: pure rules (new-chat default, chip order, sidebar grouping, folder drops) plus the add/rename/pin/remove
   actions and the project bar of the empty conversation view. The pure part is loaded by node tests. */
(() => {
  'use strict';
  const root = typeof window === 'object' ? window : globalThis;
  const H = root.H || (root.H = {});

  const key = p => String(p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  const samePath = (a, b) => !!a && !!b && key(a) === key(b);
  const base = p => { const s = String(p || '').replace(/[\\/]+$/, ''); return s.split(/[\\/]/).pop() || s; };
  const time = p => String(p.lastUsedAt || p.createdAt || '');

  /** Project for a new chat: an explicit choice, else the sidebar selection (open conversation, then selected group). Never the last used one by default. */
  function defaultProject({ explicit, current, selected } = {}) {
    if (typeof explicit === 'string' && explicit) return explicit;
    if (current && current.project) return current.project;
    if (typeof selected === 'string' && selected) return selected;
    return '';
  }

  /** Pinned first, then most recently used. */
  function ordered(projects) {
    return [...(projects || [])].sort((a, b) => (b.pinned === true) - (a.pinned === true) || time(b).localeCompare(time(a)));
  }

  /** Chips for the empty view: up to `limit` projects, always including the active one. */
  function chips(projects, active, limit = 5) {
    const list = ordered(projects);
    const top = list.slice(0, limit);
    if (active && !top.some(p => samePath(p.path, active))) {
      const found = list.find(p => samePath(p.path, active)) || { path: active, name: base(active), pinned: false };
      top.unshift(found);
      if (top.length > limit) top.pop();
    }
    return top.map(p => ({ path: p.path, name: p.name || base(p.path), active: samePath(p.path, active), project: p }));
  }

  /** Sidebar groups: listed projects (even without conversations) in list order, then projects only known from conversations. */
  function sidebarGroups(projects, convs) {
    const groups = [];
    const byKey = new Map();
    for (const p of ordered(projects)) {
      const g = { key: key(p.path), path: p.path, name: p.name || base(p.path), project: p, items: [] };
      groups.push(g); byKey.set(g.key, g);
    }
    for (const c of convs) {
      const k = key(c.project);
      let g = byKey.get(k);
      if (!g) { g = { key: k, path: c.project || '', name: base(c.project) || '未指定项目', project: null, items: [] }; groups.push(g); byKey.set(k, g); }
      g.items.push(c);
    }
    return groups;
  }

  /** Split drop entries ({ isDirectory, path }) into folder paths, plain files, and folders whose path is unavailable (browser). */
  function classifyDrop(entries) {
    const folders = [], files = [];
    let unknownFolders = 0;
    for (const e of entries) {
      if (e.isDirectory) { if (e.path) folders.push(e.path); else unknownFolders += 1; }
      else files.push(e.file);
    }
    return { folders, files, unknownFolders };
  }

  H.projectsLogic = { key, samePath, defaultProject, ordered, chips, sidebarGroups, classifyDrop };
  if (typeof document === 'undefined') return;

  const S = () => H.state;
  const pathFor = file => {
    const get = root.harnessDesktop && root.harnessDesktop.getPathForFile;
    if (typeof get !== 'function' || !file) return null;
    try { return get(file) || null; } catch { return null; }
  };

  /** Read a DataTransfer during the drop event; entries must be taken synchronously. */
  function dropEntries(dt) {
    const entries = [];
    for (const item of [...(dt && dt.items || [])]) {
      if (item.kind !== 'file') continue;
      const entry = typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null;
      const file = item.getAsFile();
      entries.push({ isDirectory: !!(entry && entry.isDirectory), path: entry && entry.isDirectory ? pathFor(file) : null, file });
    }
    return classifyDrop(entries);
  }

  function setList(list) {
    S().projects = Array.isArray(list) ? list : [];
    H.sidebar && H.sidebar.schedule();
    if (!H.current || !H.current()) H.view && H.view.render();
  }

  async function reload() {
    try { setList((await H.api.projects()).projects); } catch { /* keep the current list */ }
  }

  /** Add a folder (asking with the picker when none is given). Resolves with the project or null. */
  async function add(path, { initial } = {}) {
    let target = path;
    if (!target) target = await H.pickFolder(initial || '');
    if (!target) return null;
    try {
      const r = await H.api.addProject({ path: target });
      setList(r.projects);
      return r.project;
    } catch (e) {
      if (e.status === 409) {
        const ok = await H.confirm({ title: '这个文件夹范围很大', body: e.message, ok: '仍然添加' });
        if (!ok) return null;
        try { const r = await H.api.addProject({ path: target, allowBroad: true }); setList(r.projects); return r.project; }
        catch (e2) { H.toast(e2.message, 'error'); return null; }
      }
      H.toast(e.message, 'error');
      return null;
    }
  }

  /** Pick and validate a project folder; resolves with its physical path or null. */
  async function choose(initial) {
    const p = await add(null, { initial });
    return p ? p.path : null;
  }

  function useForDraft(path) {
    S().draft.project = path;
    S().selectedProject = path;
    H.view.render();
    H.composer.sync();
    H.panels && H.panels.reset();
  }

  async function chooseOther() {
    const path = await choose(S().draft.project);
    if (path) useForDraft(path);
  }

  /** Folders dropped on the sidebar, the empty view or the composer. */
  async function onFolderDrop(paths, where, unknownFolders = 0) {
    if (unknownFolders && !paths.length) { H.toast('浏览器里拿不到文件夹路径，请用“添加项目”选择或输入路径', 'warning'); return; }
    let last = null;
    if (where === 'composer' && H.current()) {
      if (paths[0]) await H.actions.patchCurrent({ project: paths[0] });
      return;
    }
    for (const path of paths) { const p = await add(path); if (p) last = p; }
    if (last && where === 'empty' && !H.current()) useForDraft(last.path);
    else if (last) H.toast(`已添加项目“${last.name}”`, 'success');
  }

  function promptText({ title, value, label }) {
    return new Promise(resolve => {
      const h = H.h;
      const input = h('input', { class: 'input', value: value || '', 'aria-label': label, maxlength: '120' });
      const ok = h('button', { type: 'button', class: 'btn primary', text: '确定' });
      const cancel = h('button', { type: 'button', class: 'btn', text: '取消' });
      const d = h('dialog', { class: 'modal confirm project-rename', 'aria-label': title }, h('h2', { text: title }), input, h('div', { class: 'modal-actions' }, cancel, ok));
      let settled = false;
      const done = v => { if (settled) return; settled = true; if (d.open) d.close(); d.remove(); resolve(v); };
      ok.addEventListener('click', () => done(input.value.trim() || null));
      cancel.addEventListener('click', () => done(null));
      input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); done(input.value.trim() || null); } });
      d.addEventListener('cancel', e => { e.preventDefault(); done(null); });
      document.body.append(d); d.showModal(); input.focus(); input.select();
    });
  }

  async function rename(p) {
    const name = await promptText({ title: '重命名项目', value: p.name, label: '项目名称' });
    if (!name || name === p.name) return;
    try { setList((await H.api.updateProject(p.id, { name })).projects); } catch (e) { H.toast(e.message, 'error'); }
  }
  async function togglePin(p) {
    try { setList((await H.api.updateProject(p.id, { pinned: !p.pinned })).projects); } catch (e) { H.toast(e.message, 'error'); }
  }
  async function remove(p) {
    const ok = await H.confirm({ title: '从列表移除项目', body: `从项目列表移除“${p.name}”？只是不再显示在列表里，文件夹和已有对话都不会被删除。`, ok: '移除' });
    if (!ok) return;
    try { setList((await H.api.removeProject(p.id)).projects); } catch (e) { H.toast(e.message, 'error'); }
  }
  const canOpen = () => !!(root.harnessDesktop && typeof root.harnessDesktop.openFolder === 'function');
  async function openFolder(path) {
    try { if (!(await root.harnessDesktop.openFolder(path))) H.toast('打不开这个文件夹，它可能已被移动或删除', 'warning'); }
    catch (e) { H.toast(e.message || String(e), 'error'); }
  }

  /** Menu items for one sidebar project group. */
  function menuItems(group) {
    const p = group.project;
    const items = [{ label: '新对话', icon: 'plus', onSelect: () => H.actions.newChat(group.path) }];
    if (group.path) items.push({ label: '导入会话文字…', icon: 'folder', onSelect: () => {
      const picker = document.createElement('input');
      picker.type = 'file'; picker.accept = '.json,application/json';
      picker.onchange = async () => {
        try {
          const file = picker.files?.[0];
          if (!file) return;
          if (file.size > 4 * 1024 * 1024) throw new Error('会话文字超过 4 MiB');
          const bundle = JSON.parse(await file.text());
          if (!(bundle?.format === 'zhiheng-chat-text-v1' && Array.isArray(bundle.turns))) throw new Error('无效的执衡会话文字文件');
          await H.actions.importCopy(bundle, group.path);
        } catch (e) { H.toast(e.message, 'error'); }
      };
      picker.click();
    } });
    if (p) items.push({ label: '重命名', icon: 'edit', onSelect: () => rename(p) }, { label: p.pinned ? '取消置顶' : '置顶', icon: 'pin', onSelect: () => togglePin(p) });
    else if (group.path) items.push({ label: '加入项目列表', icon: 'plus', onSelect: () => add(group.path) });
    if (canOpen() && group.path) items.push({ label: '在文件管理器中打开', icon: 'folder', onSelect: () => openFolder(group.path) });
    if (p) items.push('-', { label: '从列表移除', icon: 'x', danger: true, onSelect: () => remove(p) });
    return items;
  }

  /** Compact project bar for the empty conversation view. */
  function bar() {
    const h = H.h, icon = H.icon;
    const active = S().draft.project;
    const list = chips(S().projects, active);
    const row = h('div', { class: 'project-bar-chips', role: 'group', 'aria-label': '选择项目' },
      list.map(c => h('button', { type: 'button', class: 'project-chip' + (c.active ? ' active' : ''), title: c.path, 'aria-pressed': String(c.active), onclick: () => useForDraft(c.path) }, icon('folder'), h('span', { class: 'project-chip-name', text: c.name }))),
      h('button', { type: 'button', class: 'project-chip other', onclick: () => chooseOther() }, icon('plus'), h('span', { text: '选择其他文件夹…' })));
    return h('div', { class: 'project-bar' },
      h('div', { class: 'project-bar-label', text: active ? '在这个项目中工作' : '先选择一个项目文件夹' }), row,
      active ? h('div', { class: 'project-bar-path mono', text: active, title: active }) : h('div', { class: 'project-bar-hint', text: '也可以把文件夹拖到这里或左侧栏' }));
  }

  H.projects = { reload, add, choose, chooseOther, useForDraft, onFolderDrop, dropEntries, menuItems, bar, rename, togglePin, remove, openFolder, canOpen };
})();
