/* Right panel: changes, project files, subagents, and the current or latest run. */
(() => {
  'use strict';
  const H = window.H, h = H.h, S = H.state, fmt = H.fmt, icon = H.icon;
  // Keep keyboard traversal in visual order as the inspector gains panes.
  const TABS = [...document.querySelectorAll('.panel-tabs [data-tab]')].map(b=>b.dataset.tab);
  let tab = TABS.includes(localStorage.getItem('zh.v2.tab')) ? localStorage.getItem('zh.v2.tab') : 'changes';
  let raf = 0, agentFocus = null;
  const sig = { changes: '', agents: '', todo: '' };
  const AUTO_OPEN_FILE_LIMIT = 32;
  const fileOpen = new Map();
  const fileKey = (turnId, blockId) => JSON.stringify([S.currentId, turnId, blockId]);
  const $ = id => document.getElementById(id);
  const monitorEnabled = () => S.settings?.features?.taskMonitor === true;

  /** Reuse the todo tab and its existing navigation for the optional run view. */
  function markTodoTab() {
    const button = $('tab-todo');
    const label = monitorEnabled() ? '运行' : '待办';
    if (button.textContent !== label) button.textContent = label;
  }

  function initSite() {
    const form=$('site-form'),address=$('site-address'),surface=$('site-surface'),message=$('site-state'),outside=$('site-external');
    if(!form)return;
    const desktop=window.harnessDesktop;
    const tr=(zh,en)=>document.documentElement.lang==='en'?en:zh;
    const button=action=>form.querySelector('[data-site="'+action+'"]');
    let active=false,serial=0,frame=0,last='';
    function bounds(){
      if(tab!=='site'||!H.layout.rightOpen()||!surface.offsetWidth||document.querySelector('dialog[open]'))return null;
      const {x,y,width,height}=surface.getBoundingClientRect();
      // Unrelated hints elsewhere on screen must not blink the entire guest.
      for(const popup of document.querySelectorAll(':popover-open')){
        const r=popup.getBoundingClientRect();
        if(r.right>x&&r.bottom>y&&r.left<x+width&&r.top<y+height)return null;
      }
      return {x:Math.round(x),y:Math.round(y),width:Math.floor(width),height:Math.floor(height)};
    }
    function place(){
      frame=0;
      if(!active)return;
      const value=bounds(),sig=JSON.stringify(value);
      if(sig!==last){last=sig;void desktop.site('bounds',value);}
    }
    function schedule(){if(active&&!frame)frame=requestAnimationFrame(place);}
    new ResizeObserver(schedule).observe(surface);
    // Chat streams mutate thousands of descendants but cannot move the panel.
    const layoutObserver=new MutationObserver(schedule);
    for(const el of [$('app'),$('panel'),$('pane-site')])
      layoutObserver.observe(el,{attributes:true,attributeFilter:['hidden','class','style']});
    new MutationObserver(schedule).observe(document.body,{subtree:true,attributes:true,attributeFilter:['open']});
    window.addEventListener('resize',schedule);
    document.addEventListener('toggle',schedule,true);
    function resetSite(){
      serial++;
      if(active)void desktop.site('close');
      active=false;address.value='';last='';outside.hidden=true;outside.removeAttribute('href');
      for(const b of form.querySelectorAll('[data-site]'))b.disabled=true;
      message.textContent=tr('打开项目开发服务或 HTTPS 网页','Open a local server or HTTPS page');
    }
    window.addEventListener('harness:current-conversation',resetSite);
    function updateUrl(value){
      outside.href=value;outside.hidden=false;
      if(document.activeElement!==address)address.value=value;
    }
    desktop?.onSiteState?.(state=>{
      if(!active)return;
      updateUrl(state.url);
      button('back').disabled=!state.back;button('forward').disabled=!state.forward;
      message.textContent=state.status==='ready'?tr('隔离预览','Isolated preview'):tr('页面未能载入，可在浏览器中打开','Could not load. Try your browser.');
    });
    async function visit(value){
      let url;
      try{
        const typed=value.trim();
        url=new URL(/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(typed)?'http://'+typed:typed);
        const local=['127.0.0.1','localhost','[::1]'].includes(url.hostname);
        if(url.username||url.password||url.origin===location.origin||!(url.protocol==='https:'||local&&url.protocol==='http:'))throw Error();
      }catch{message.textContent=tr('请输入 HTTPS 或本机开发地址','Enter an HTTPS or localhost URL');return;}
      if(active&&outside.href===url.href){address.value=url.href;return;}
      const id=++serial;
      if(active){active=false;await desktop.site('close');}
      if(id!==serial)return;
      updateUrl(url.href);address.value=url.href;
      if(!desktop?.site){message.textContent=tr('内嵌预览需桌面版','Inline preview requires the desktop app');return;}
      message.textContent=tr('正在打开…','Opening…');
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      if(id!==serial)return;
      active=true;last='';
      const opened=await desktop.site('open',{url:url.href,bounds:bounds()}).catch(()=>false);
      if(id!==serial)return;
      active=opened;button('reload').disabled=button('close').disabled=!active;
      if(!active)message.textContent=tr('无法内嵌，请使用浏览器打开','Open in your browser instead');
      schedule();
    }
    form.onsubmit=e=>{e.preventDefault();void visit(address.value.trim());};
    address.onfocus=()=>address.select();
    for(const b of form.querySelectorAll('[data-site]'))b.onclick=()=>b.dataset.site==='close'?resetSite():desktop.site(b.dataset.site);
    // Ordinary clicks open the side pane. Modifier-click preserves the external browser.
    $('chat').addEventListener('click',event=>{
      const link=event.target.closest('.md a[href]');
      if(!desktop?.site||!link||event.defaultPrevented||event.ctrlKey||event.metaKey||event.shiftKey||event.altKey||event.button!==0)return;
      if(!/^https:\/\//i.test(link.getAttribute('href'))&&!/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(link.getAttribute('href')))return;
      event.preventDefault();show('site');void visit(link.href);
    });
  }

  function init() {
    initSite();
    for (const b of document.querySelectorAll('.panel-tabs [data-tab]')) b.addEventListener('click', () => show(b.dataset.tab));
    document.querySelector('.panel-tabs').addEventListener('keydown', e => {
      const current = TABS.indexOf(e.target.closest('[data-tab]')?.dataset.tab);
      if (current < 0 || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
      e.preventDefault();
      const i = e.key === 'Home' ? 0 : e.key === 'End' ? TABS.length - 1
        : (current + (e.key === 'ArrowRight' ? 1 : -1) + TABS.length) % TABS.length;
      const next = TABS[i];
      show(next);
      document.querySelector(`.panel-tabs [data-tab="${next}"]`).focus();
    });
    $('btn-close-right').addEventListener('click', () => H.layout.toggleRight(false));
    // The chat enters its loading state before navigation has fetched the new turn history.
    new MutationObserver(() => {
      discardFilesScope();
      discardChangesScope();
    }).observe($('chat'), { childList: true });
    window.addEventListener('harness:event', onFileReviewEvent);
    markTodoTab();
    markTabs();
  }

  function markTabs() {
    for (const b of document.querySelectorAll('.panel-tabs [data-tab]')) {
      const on = b.dataset.tab === tab;
      b.setAttribute('aria-selected', String(on));
      b.tabIndex = on ? 0 : -1;
    }
    for (const p of document.querySelectorAll('.panel .pane')) p.hidden = p.dataset.pane !== tab;
  }

  function show(name, { open = true } = {}) {
    H.botDock?.hide(false);
    if (tab === 'files' && name !== tab) closePreview();
    tab = name;
    localStorage.setItem('zh.v2.tab', name);
    markTabs();
    if (open && !H.layout.rightOpen()) H.layout.toggleRight(true);
    render(true);
  }

  function refresh(force) {
    markTodoTab();
    discardChangesScope();
    if (changesView?.git && !turnReviewEnabled()) syncChangesSources(changesView);
    if (force) { sig.changes = sig.agents = sig.todo = ''; }
    if (!H.layout.rightOpen()) return;
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; render(false); });
  }

  function render(force) {
    if (force) { sig.changes = sig.agents = sig.todo = ''; }
    if (tab === 'changes') renderChanges();
    else if (tab === 'files') renderFiles();
    else if (tab === 'agents') renderAgents();
    else if (tab === 'research') renderResearch();
    else if (tab !== 'site') renderTodo();
  }

  function emptyNote(text) { return h('div', { class: 'pane-empty', text }); }

  /* ---------- changes ---------- */
  let changesView, reviewTarget = null;
  const turnReviewEnabled = () => S.settings?.features?.turnReview === true;
  let restoreDetails = null;
  const FILE_RESTORE_RETRY_MS = 200;
  const pendingRestores = new Map();
  const GIT_VIEWS = [
    ['all', '未提交', '工作区没有改动。'],
    ['unstaged', '未暂存', '没有未暂存的改动。'],
    ['staged', '已暂存', '没有已暂存的改动。'],
    ['untracked', '未跟踪', '没有未跟踪的文件。'],
  ];

  /** Compare live scope while the next conversation is still loading. */
  function changesScopeActive(view) {
    return changesView === view && view.conversationId === S.currentId && view.project === H.project();
  }

  /** Release the old search, recorded changes and Git reads together on navigation. */
  function discardChangesScope() {
    if (restoreDetails && restoreDetails.scope !== fileReviewScope()) restoreDetails = null;
    if (changesView && !changesScopeActive(changesView)) {
      changesView.pane.replaceChildren();
      changesView = undefined;
      sig.changes = '';
    }
  }

  /** Key file requests by the selected conversation and exact project. */
  function fileReviewScope() {
    return JSON.stringify([S.currentId, H.project()]);
  }

  /** Bind file operations to the selected conversation's project. */
  function fileReviewActive(view) {
    return view.conversationId && view.project && S.convs.get(view.conversationId)?.project === view.project &&
      changesScopeActive(view) && turnReviewEnabled();
  }

  /** Match the same terminal turn in SSE, visible history, and the host projection. */
  function fileRestoreBoundary(turn) {
    if (!turn?.endedAt || turn.status === 'running') return null;
    return JSON.stringify([turn.endedAt, turn.withdrawnAt ?? null]);
  }

  /** Share one read for the same finished turn across entry points and event replay. */
  function queueFileRestoreDetails(turn, { force = false, selected = false } = {}) {
    const boundary = fileRestoreBoundary(turn);
    if (!boundary || !turn.blocks.some(block => block.kind === 'change')) return;
    const scope = fileReviewScope();
    if (!force && changesView?.scope === scope && changesView.fileReview.boundaries.get(turn.id) === boundary) return;
    if (!force && restoreDetails?.scope === scope && restoreDetails.turnId === turn.id &&
      restoreDetails.boundary === boundary) return;
    restoreDetails = { scope, turnId: turn.id, boundary, selected, reading: false };
  }

  /** Keep host eligibility and the last confirmed state apart from raw SSE block copies. */
  function recordFileRestore(records, turn, block) {
    records.set(fileKey(turn.id, block.id), {
      endedAt: turn.endedAt, withdrawnAt: turn.withdrawnAt, path: block.change.path,
      state: block.fileRestore, reverted: block.change.reverted,
      eligible: block.fileRestoreEligible === true && !turn.undone && !turn.checkpointRetired && turn.status !== 'running',
    });
  }

  /** A resumed or withdrawn turn needs a fresh projection for its recorded file. */
  function fileRestoreRecord(view, turn, block) {
    const record = view.fileReview.records.get(fileKey(turn.id, block.id));
    return record && record.endedAt === turn.endedAt && record.withdrawnAt === turn.withdrawnAt &&
      record.path === block.change.path ? record : null;
  }

  /** Apply only confirmed restore fields to the matching change card, leaving its diff and turn intact. */
  function applyFileRestoreRecords(view, onlyTurnId) {
    if (!changesScopeActive(view) || !view.fileReview.records.size) return;
    for (const turn of S.turns) {
      if ((onlyTurnId && turn.id !== onlyTurnId) || turn.undone || turn.status === 'running') continue;
      for (const [i, block] of turn.blocks.entries()) {
        if (block.kind !== 'change') continue;
        const record = fileRestoreRecord(view, turn, block);
        if (!record || (block.fileRestore === record.state && block.change.reverted === record.reverted)) continue;
        const updated = { ...block, fileRestore: record.state, change: { ...block.change, reverted: record.reverted } };
        turn.blocks[i] = updated;
        H.patchBlock(document.querySelector(`#chat > article[data-turn-id="${CSS.escape(turn.id)}"]`), turn, updated);
      }
    }
  }

  /** Read the existing conversation detail after the host has settled, without replacing the chat or draft. */
  async function refreshFileRestoreDetails(view) {
    const target = restoreDetails;
    if (target?.scope !== view.scope || target.reading || !fileReviewActive(view) || pendingRestores.has(view.scope)) return;
    const active = () => restoreDetails === target && fileReviewActive(view) &&
      (!target.selected || reviewTarget?.turnId === target.turnId) &&
      fileRestoreBoundary(S.turns.find(turn => turn.id === target.turnId)) === target.boundary;
    target.reading = true;
    try {
      for (let attempt = 0; attempt < 2 && active(); attempt++) {
        const detail = await H.api.conversation(view.conversationId).catch(() => null);
        if (!active()) return;
        if (detail && (detail.conversation?.id !== view.conversationId || detail.conversation.project !== view.project)) return;
        const settled = detail?.turns?.find(turn => turn.id === target.turnId);
        if (fileRestoreBoundary(settled) !== target.boundary) {
          // The SSE boundary may reach us before HTTP has projected the same terminal turn.
          if (attempt === 0) await new Promise(resolve => setTimeout(resolve, FILE_RESTORE_RETRY_MS));
          continue;
        }
        const visible = new Map(S.turns.map(turn => [turn.id, fileRestoreBoundary(turn)]));
        const { boundaries, records } = view.fileReview;
        for (const turn of detail.turns) {
          const boundary = fileRestoreBoundary(turn);
          if (!boundary || visible.get(turn.id) !== boundary) continue;
          boundaries.set(turn.id, boundary);
          for (const block of turn.blocks) if (block.kind === 'change') recordFileRestore(records, turn, block);
        }
        applyFileRestoreRecords(view);
        syncFileRestoreRows(view);
        return;
      }
    } finally {
      if (restoreDetails === target) restoreDetails = null;
    }
  }

  /** Reconcile after the reducer. A raw block or turn event is not a new eligibility projection. */
  function onFileReviewEvent({ detail: event }) {
    if (!S.currentId) return;
    const incoming = event.type === 'turn' ? event.turn : null;
    const change = event.type === 'block' && event.block?.kind === 'change' ? event.block : null;
    if ((!incoming && !change) || (incoming?.conversationId ?? event.conversationId) !== S.currentId) return;
    const turnId = incoming?.id ?? event.turnId;
    const scope = fileReviewScope();
    const previous = S.turns.find(turn => turn.id === turnId);
    const boundary = fileRestoreBoundary(incoming);
    const boundaryChanged = boundary && boundary !== fileRestoreBoundary(previous);
    const changedState = change?.fileRestore !== undefined &&
      change.fileRestore !== previous?.blocks.find(block => block.id === change.id)?.fileRestore;
    // Remember completion while the feature is off. Reading details remains gated by the feature.
    if (boundaryChanged) queueFileRestoreDetails(incoming);
    else if (changedState && !pendingRestores.has(scope)) queueFileRestoreDetails(previous, { force: true });
    const view = changesView;
    if (!view || view.scope !== scope) return;
    queueMicrotask(() => {
      if (!changesScopeActive(view)) return;
      applyFileRestoreRecords(view, turnId);
      void refreshFileRestoreDetails(view);
    });
  }

  /** Resolve the exact row again before enabling or sending an operation. */
  function fileRestoreTarget(view, row) {
    if (!fileReviewActive(view)) return null;
    const turn = S.turns.find(item => item.id === row.turnId);
    if (!turn || turn.undone || turn.checkpointRetired || turn.status === 'running') return null;
    const block = turn.blocks.find(item => item.kind === 'change' && item.id === row.blockId);
    if (!block || block.change.path !== row.path || (turn.withdrawnAt && block.change.reverted)) return null;
    let record = fileRestoreRecord(view, turn, block);
    if (!record && block.fileRestoreEligible === true) {
      recordFileRestore(view.fileReview.records, turn, block);
      record = fileRestoreRecord(view, turn, block);
    }
    if (!record?.eligible) return null;
    return { turn, block, direction: record.state === 'restored' ? 'reapply' : 'restore' };
  }

  /** Update mounted controls without replacing their details, diff or search highlights. */
  function syncFileRestoreRows(view, rows = view.fileReview.rows.values()) {
    const enabled = fileReviewActive(view);
    const pending = pendingRestores.get(view.scope);
    for (const row of rows) {
      const target = enabled ? fileRestoreTarget(view, row) : null;
      const loseFocus = !target && document.activeElement === row.button;
      row.button.hidden = !target;
      const label = target?.direction === 'reapply' ? '重做' : '还原此文件';
      if (row.button.textContent !== label) row.button.textContent = label;
      row.button.setAttribute('aria-disabled', String(!!pending));
      const feedback = enabled ? view.fileReview.feedback.get(row.key) : null;
      const text = feedback?.text ?? '';
      row.feedback.hidden = !text;
      row.feedback.classList.toggle('field-error', !!feedback?.error);
      if (row.feedback.textContent !== text) row.feedback.textContent = text;
      if (loseFocus) row.details.firstElementChild.focus({ preventScroll: true });
    }
  }

  /** Confirm the precise path and turn with initial focus on Cancel. */
  function confirmFileRestore(row, direction) {
    const redo = direction === 'reapply';
    const title = redo ? '重做此文件' : '还原此文件';
    const dialog = h('dialog', { class: 'modal confirm file-restore-confirm', 'aria-label': title },
      h('h2', { text: title }),
      h('p', { class: 'modal-body' }, `第 ${row.number} 轮`, h('br'), h('span', { class: 'mono', text: row.path })),
      h('form', { method: 'dialog', class: 'modal-actions' },
        h('button', { type: 'submit', class: 'btn', value: 'cancel', autofocus: true, text: '取消' }),
        h('button', { type: 'submit', class: 'btn danger-solid', value: 'apply', text: redo ? '重做' : title })));
    return new Promise(resolve => {
      dialog.addEventListener('close', () => {
        const confirmed = dialog.returnValue === 'apply';
        dialog.remove();
        resolve(confirmed);
      }, { once: true });
      document.body.append(dialog);
      dialog.showModal();
    });
  }

  /** Publish a successful write only from the host response and keep refusals on the affected row. */
  async function restoreFile(view, row) {
    const target = fileRestoreTarget(view, row);
    if (!target || pendingRestores.has(view.scope)) return;
    pendingRestores.set(view.scope, row.key);
    syncFileRestoreRows(view);
    let sent = false;
    try {
      if (!await confirmFileRestore(row, target.direction)) return;
      const latest = fileRestoreTarget(view, row);
      if (!latest || latest.turn.endedAt !== target.turn.endedAt || latest.turn.withdrawnAt !== target.turn.withdrawnAt ||
        latest.direction !== target.direction) return;
      sent = true;
      if (restoreDetails?.scope === view.scope) restoreDetails = null;
      view.fileReview.feedback.delete(row.key);
      syncFileRestoreRows(view);
      const { changed, canReapply, block } = await H.api.restoreFile(view.conversationId, {
        turnId: row.turnId, blockId: row.blockId, direction: target.direction,
      });
      if (!changesScopeActive(view)) return;
      const expected = target.direction === 'restore' ? 'restored' : 'reapplied';
      if (block?.kind !== 'change' || block.id !== row.blockId || block.change?.path !== row.path ||
        typeof changed !== 'boolean' || canReapply !== (block.fileRestore === 'restored') ||
        (changed && block.fileRestore !== expected)) throw new Error('服务端未返回所选文件的操作状态。');
      recordFileRestore(view.fileReview.records, latest.turn, block);
      applyFileRestoreRecords(view, row.turnId);
      view.fileReview.feedback.set(row.key, { text: changed
        ? expected === 'restored' ? '已还原此文件。' : '已重做此文件。'
        : '工作区文件内容未变更。' });
    } catch (error) {
      if (changesScopeActive(view)) view.fileReview.feedback.set(row.key, { text: error.message, error: true });
    } finally {
      pendingRestores.delete(view.scope);
      const current = changesView;
      if (current?.scope === view.scope && changesScopeActive(current)) {
        syncFileRestoreRows(current);
        if (sent) {
          queueFileRestoreDetails(S.turns.find(turn => turn.id === row.turnId), { force: true });
        }
        void refreshFileRestoreDetails(current);
      }
    }
  }

  /** Register the action with the same exact turn and block as its diff. */
  function mountFileRestoreRow(view, details, turn, block, number) {
    const key = fileKey(turn.id, block.id);
    const button = h('button', { type: 'button', class: 'btn sm change-file-restore', hidden: true });
    const feedback = h('p', { class: 'change-file-feedback muted', role: 'status', hidden: true });
    const row = { key, turnId: turn.id, blockId: block.id, number, path: block.change.path, details, button, feedback };
    view.fileReview.rows.set(key, row);
    button.addEventListener('click', () => { void restoreFile(view, row); });
    details.append(button, feedback);
    syncFileRestoreRows(view, [row]);
  }

  /** Shorten display only when the recorded path is clearly under the conversation's project. */
  function reviewPathLabel(path, project) {
    if (!project) return path;
    const windows = /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/.?][^\\/]*[\\/][^\\/]+)/i.test(project);
    if (!windows && !/^\/(?!\/)/.test(project)) return path;
    const root = windows ? project.replaceAll('\\', '/') : project;
    const full = windows ? path.replaceAll('\\', '/') : path;
    const prefix = root.replace(/\/+$/, '') + '/';
    if (!full.startsWith(prefix) || /(?:^|\/)\.{1,2}(?:\/|$)/.test(full)) return path;
    const relative = full.slice(prefix.length);
    if (relative.split('/').some(part => !part || (windows && /[ .]$/.test(part)))) return path;
    return relative;
  }

  /** Search the diff previews in the change list currently shown in the panel. */
  function diffSearch() {
    const input = h('input', { type: 'search', placeholder: '搜索文件路径或 Diff 行', 'aria-label': '搜索本对话的差异', 'aria-describedby': 'diff-search-scope', maxlength: '256' });
    const button = (label, glyph) => h('button', { type: 'button', class: 'icon-btn xs', title: label, 'aria-label': label }, icon(glyph));
    const previous = button('上一条匹配', 'arrow-up'), next = button('下一条匹配', 'arrow-down');
    const clear = button('清除搜索', 'x');
    const status = h('span', { class: 'diff-search-count', role: 'status' });
    const scope = h('div', { id: 'diff-search-scope', class: 'diff-search-scope', text: '范围：本对话的文件路径和 Diff 文本预览' });
    const limits = h('div', { class: 'diff-search-scope', hidden: true });
    const el = h('div', { class: 'diff-search', role: 'search', 'aria-label': '变更 Diff 搜索' },
      h('div', { class: 'diff-search-controls' }, input, status, previous, next, clear), scope, limits);
    let files = [], hits = [], selected = -1, activeEl, opened, matcher, previousTurnId;

    function select(index, scroll) {
      activeEl?.classList.remove('diff-search-active');
      const oldMark = activeEl?.querySelector('mark.diff-search-mark');
      if (oldMark) oldMark.replaceWith(oldMark.textContent);
      const hit = hits[index];
      if (opened && opened !== hit?.file) { opened.details.open = false; opened = null; }
      selected = index;
      activeEl = null;
      if (hit) {
        const { file, rowIndex } = hit;
        if (rowIndex < 0) {
          activeEl = file.details.firstElementChild;
          if (scroll) activeEl.scrollIntoView({ block: 'center', inline: 'nearest' });
        } else {
          if (!file.details.open) { opened = file; file.details.open = true; }
          activeEl = file.paint().querySelector('.patch').children[rowIndex];
          const text = activeEl.querySelector('.code, .pl-hunk');
          const value = text.textContent;
          const match = matcher.exec(value);
          const mark = h('mark', { class: 'diff-search-mark', text: match[0] });
          text.replaceChildren(value.slice(0, match.index), mark, value.slice(match.index + match[0].length));
          if (scroll) mark.scrollIntoView({ block: 'center', inline: 'nearest' });
        }
        activeEl.classList.add('diff-search-active');
      }
      status.textContent = hit ? `${index + 1} / ${hits.length} 条` : matcher ? '0 条匹配' : '';
      previous.disabled = next.disabled = hits.length < 2;
      clear.disabled = !input.value;
    }

    function update({ preserve = false, scroll = false } = {}) {
      const prior = preserve ? hits[selected] : null;
      const query = input.value;
      matcher = query ? new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu') : null;
      hits = [];
      let unavailable = 0, truncated = 0, hidden = 0;
      if (matcher) for (const file of files) {
        if (matcher.test(file.path) || matcher.test(file.displayPath)) hits.push({ file, rowIndex: -1 });
        const preview = file.preview();
        if (preview.unavailable) unavailable++;
        if (preview.truncated) truncated++;
        hidden += preview.hidden;
        preview.rows.forEach((row, rowIndex) => {
          if (matcher.test(row.text)) hits.push({ file, rowIndex });
        });
      }
      const notes = [];
      if (unavailable) notes.push(`${unavailable} 处无文本预览`);
      if (truncated) notes.push(`${truncated} 处 Diff 已截短`);
      if (hidden) notes.push(`${hidden} 行超出预览上限`);
      limits.textContent = notes.length ? `未搜索全部 Diff 行 · ${notes.join(' · ')}` : '';
      limits.hidden = !notes.length;
      const same = prior ? hits.findIndex(hit => hit.file.key === prior.file.key && hit.rowIndex === prior.rowIndex) : -1;
      select(hits.length ? Math.max(0, same) : -1, scroll);
    }

    function move(delta) {
      if (hits.length) select((selected + delta + hits.length) % hits.length, true);
    }
    function resetQuery() {
      input.value = '';
      input.focus();
      update();
    }
    previous.onclick = () => move(-1);
    next.onclick = () => move(1);
    clear.onclick = resetQuery;
    input.addEventListener('input', event => { if (!event.isComposing) update({ scroll: true }); });
    input.addEventListener('compositionend', () => update({ scroll: true }));
    input.addEventListener('keydown', event => {
      if (event.isComposing) return;
      if (event.key === 'Enter') { event.preventDefault(); move(event.shiftKey ? -1 : 1); }
      if (event.key === 'Escape' && input.value) { event.preventDefault(); event.stopPropagation(); resetQuery(); }
    });
    update();
    return {
      el,
      setFiles(nextFiles, turnId) {
        files = nextFiles;
        const target = turnId === undefined ? '本对话' : '本轮';
        input.setAttribute('aria-label', `搜索${target}的差异`);
        scope.textContent = `范围：${target}的文件路径和 Diff 文本预览`;
        // Match positions belong to the current list. Keep the query when the list's scope changes.
        update({ preserve: turnId === previousTurnId });
        previousTurnId = turnId;
      },
      toggle(file) {
        // Search clears 'opened' before the previous hit's async toggle fires.
        if (opened === file) {
          if (file.details.open) return;
          opened = null;
        } else if (file.preferredOpen === file.details.open) return;
        file.preferredOpen = file.details.open;
        fileOpen.set(file.key, file.preferredOpen);
      },
    };
  }

  /** Reuse the conversation's search and Git view when the selected turn changes. */
  function renderChanges() {
    discardChangesScope();
    const pane = $('pane-changes');
    let turns = S.turns.filter(t => t.blocks.some(b => b.kind === 'change'));
    const project = H.project();
    const reviewEnabled = turnReviewEnabled();
    if (reviewTarget && (!reviewEnabled || reviewTarget.conversationId !== S.currentId ||
      reviewTarget.project !== project || !turns.some(t => t.id === reviewTarget.turnId))) reviewTarget = null;
    if (reviewTarget) turns = turns.filter(t => t.id === reviewTarget.turnId);
    if (!changesView) {
      const search = diffSearch();
      const historyHead = h('div', {}, search.el);
      const head = h('div', { class: 'changes-head' }, historyHead);
      const list = h('div');
      const fileReview = { records: new Map(), rows: new Map(), feedback: new Map(), boundaries: new Map() };
      const view = changesView = { pane, project, conversationId: S.currentId, scope: fileReviewScope(), search, head, historyHead, list, fileReview };
      pane.replaceChildren(head, list);
      if (project) {
        const content = h('div', { class: 'git-view' });
        const btn = h('button', { type: 'button', class: 'btn sm' }, icon('diff'), '查看工作区 Git 差异');
        const legacy = view.legacyGit = { el: h('div', { class: 'git-box' }, btn, content) };
        btn.addEventListener('click', () => {
          if (!turnReviewEnabled()) void readGit(view, legacy, () => paintGit(content, legacy.result));
        });
        pane.append(legacy.el);
      }
    }
    const view = changesView;
    const reviewProject = reviewEnabled ? S.convs.get(view.conversationId)?.project : null;
    syncChangesSources(view);
    void refreshFileRestoreDetails(view);
    const key = JSON.stringify([reviewProject, reviewTarget?.turnId, turns.map(t => [t.id, t.undone, t.status, t.checkpointRetired,
      t.blocks.filter(b => b.kind === 'change').map(b => {
        const { reverted, ...diff } = b.change;
        return [b.id, diff];
      })]), [...S.undoResults.keys()]]);
    if (key === sig.changes) { syncFileRestoreRows(view); return; }
    sig.changes = key;
    const scroll = pane.scrollTop;
    const { historyHead, list, search, fileReview } = view;
    const focusedRestore = [...fileReview.rows.values()].find(row => row.button === document.activeElement);
    fileReview.rows.clear();
    const entries = [];
    list.replaceChildren();
    let files = 0, add = 0, del = 0;
    for (const t of turns) for (const b of t.blocks) if (b.kind === 'change') { files++; const c = H.countPatch(b.change); add += c.add; del += c.del; }
    const lazy = files > AUTO_OPEN_FILE_LIMIT;
    const heading = h('div', { class: reviewTarget ? 'pane-head turn-review-head' : 'pane-head' },
      h('h2', { text: reviewTarget ? '本轮的改动' : '本对话的改动' }),
      files ? h('span', { class: 'pane-sub' }, `${files} 处文件改动 `, h('span', { class: 'c-add', text: '+' + add }), ' ', h('span', { class: 'c-del', text: '−' + del })) : null,
      reviewTarget ? h('button', { type: 'button', class: 'btn sm', text: '查看全部改动', onclick: () => clearTurnReview(true) }) : null);
    const headingHadFocus = historyHead.firstElementChild !== search.el && historyHead.firstElementChild.contains(document.activeElement);
    if (historyHead.firstElementChild === search.el) historyHead.prepend(heading);
    else historyHead.firstElementChild.replaceWith(heading);
    if (!turns.length) list.append(emptyNote(S.currentId ? '这个对话还没有改动文件。' : '开始对话后，这里会按轮次列出改动。'));
    const all = S.turns;
    for (const t of [...turns].reverse()) {
      const n = all.indexOf(t) + 1;
      const undoBtn = h('button', { type: 'button', class: 'btn sm', disabled: t.checkpointRetired || t.undone || t.status === 'running', title: '还原这一轮及之后各轮记录的文件改动' }, icon('undo'), t.checkpointRetired ? '检查点已清理' : t.undone ? '已撤销' : '撤销本轮');
      undoBtn.addEventListener('click', () => H.actions.undo(t));
      const section = h('section', { class: 'chg-turn' + (t.undone ? ' undone' : ''), 'data-turn-id': t.id },
        h('div', { class: 'chg-turn-head' }, h('span', { class: 'chg-turn-no', text: '第 ' + n + ' 轮' }), h('span', { class: 'chg-turn-text', text: t.userText, title: t.userText }), undoBtn));
      const result = S.undoResults.get(t.id);
      if (result) {
        const box = h('div', { class: 'undo-result' + (result.conflicts.length ? ' warn' : '') },
          h('div', { text: `已还原 ${result.restored.length} 个文件` + (result.conflicts.length ? `，${result.conflicts.length} 个文件因已被改动而跳过：` : '。') }));
        if (result.conflicts.length) box.append(h('ul', {}, result.conflicts.map(p => h('li', { class: 'mono', text: p }))));
        section.append(box);
      }
      for (const b of t.blocks) {
        if (b.kind !== 'change') continue;
        const c = b.change;
        const d = h('details', { class: 'chg-file', 'data-block-id': b.id });
        const key = fileKey(t.id, b.id);
        d.open = fileOpen.get(key) ?? !lazy;
        const displayPath = reviewPathLabel(c.path, reviewProject);
        const label = H.pathLabel(displayPath);
        label.title = c.path;
        d.append(h('summary', {}, icon('chevron-right', 'chev'), label, c.created ? h('span', { class: 'tag', text: '新建' }) : null, H.counts(c)));
        let preview, patch;
        const getPreview = () => preview ??= H.patchPreview(c);
        const paint = () => {
          // Keep the summary and its focus, without accumulating closed patches during search.
          if (lazy && !d.open && patch) {
            fileReview.rows.delete(key);
            while (d.lastChild !== d.firstChild) d.lastChild.remove();
            patch = undefined;
          }
          if (patch || !d.open) return patch;
          patch = H.patchView(c, { preview: getPreview() });
          const revise = h('button', { type:'button', class:'btn sm', text:'返回修改' });
          revise.onclick = () => {
            const draft = $('input').value;
            H.layout.toggleRight(false);
            H.composer.setText(`${draft}${draft ? '\n' : ''}请修改第 ${n} 轮的 ${c.path}：`);
          };
          d.append(patch, revise);
          if (document.documentElement?.dataset?.presentation)
            H.presentation.reviewFile(patch, JSON.stringify([view.conversationId, t.id, b.id, t.endedAt, c.path]));
          mountFileRestoreRow(view, d, t, b, n);
          return patch;
        };
        const entry = { key, path: c.path, displayPath, details: d, preferredOpen: d.open, paint, preview: getPreview };
        entries.push(entry);
        d.addEventListener('toggle', () => {
          if (!d.isConnected) return;
          search.toggle(entry);
          paint();
        });
        paint();
        section.append(d);
      }
      list.append(section);
    }
    list.classList.toggle('turn-review-files', !!reviewTarget);
    search.setFiles(entries, reviewTarget?.turnId);
    pane.scrollTop = scroll;
    if (headingHadFocus) focusChangesHeading();
    if (focusedRestore) {
      const row = fileReview.rows.get(focusedRestore.key);
      (row?.button.hidden ? row.details.firstElementChild : row?.button)?.focus({ preventScroll: true });
    }
  }

  /** Let only the newest read in the current scope publish an Explorer result. */
  async function readGit(view, git, paint) {
    if (!changesScopeActive(view)) return;
    const pending = git.result = { state: 'loading' };
    paint();
    let result;
    try {
      result = { state: 'ready', data: await H.api.explorer('git', { project: view.project }) };
    } catch (e) {
      result = { state: 'error', message: e.message };
    }
    if (!changesScopeActive(view) || git.result !== pending) return;
    git.result = result;
    paint();
  }

  /** Project each Git comparison separately, including in the uncommitted overview. */
  function paintGit(content, result, filter = GIT_VIEWS[0]) {
    content.replaceChildren();
    if (result.state === 'error') { content.append(h('p', { class: 'field-error', text: result.message })); return; }
    if (result.state === 'loading') { content.append(h('p', { class: 'muted', text: '正在获取差异…' })); return; }
    const d = result.data;
    if (!d.repository) { content.append(h('p', { class: 'muted', text: '此目录不是 Git 仓库。' })); return; }
    const [kind, , empty] = filter;
    const overview = kind === 'all';
    for (const [layer, title] of GIT_VIEWS.slice(1, 3)) {
      if (!(overview || kind === layer) || !d[layer]) continue;
      content.append(h('details', { class: 'chg-file', open: true },
        h('summary', {}, icon('chevron-right', 'chev'), h('span', { text: title })), H.patchView({ patch: d[layer] })));
    }
    if ((overview || kind === 'untracked') && d.untracked?.length) {
      content.append(h('div', { class: 'field-label', text: '未跟踪文件' }),
        h('ul', { class: 'plain-list' }, d.untracked.map(f => h('li', { class: 'mono', text: f }))));
    }
    if (!content.childElementCount) content.append(h('p', { class: 'muted', text: empty }));
    if (d.truncated) content.append(h('p', { class: 'muted', text: '差异过长，已截短。' }));
  }

  /** Keep the source buttons, sub-tabs and refresh control mounted during reads. */
  function createGitReview(view) {
    const historyButton = h('button', { type: 'button', class: 'btn sm', 'aria-pressed': 'true', text: '对话改动' });
    const gitButton = h('button', { type: 'button', class: 'btn sm', 'aria-pressed': 'false',
      'aria-label': '查看工作区 Git 差异', text: '工作区 Git' });
    const sources = h('div', { class: 'changes-sources', role: 'group', 'aria-label': '改动来源' }, historyButton, gitButton);
    const buttons = GIT_VIEWS.map(([name, label], i) => h('button', {
      id: `changes-git-${name}`, type: 'button', class: 'btn sm', role: 'tab',
      'aria-selected': String(i === 0), tabindex: i === 0 ? 0 : -1, text: label,
    }));
    const list = h('div', { class: 'changes-git-tabs', role: 'tablist', 'aria-label': 'Git 变更范围' }, buttons);
    const panel = h('div', { class: 'git-view changes-git-results', role: 'tabpanel', 'aria-labelledby': buttons[0].id, tabindex: 0, hidden: true });
    const refresh = h('button', { type: 'button', class: 'icon-btn xs', title: '刷新 Git 差异', 'aria-label': '刷新 Git 差异' }, icon('refresh'));
    const toolbar = h('div', { class: 'changes-git-toolbar', hidden: true }, list, refresh);
    const git = { sources, toolbar, panel, historyButton, gitButton, active: false, historyScroll: 0, gitScroll: 0, selected: 0 };
    const paint = () => paintGit(panel, git.result, GIT_VIEWS[git.selected]);
    git.load = () => readGit(view, git, paint);
    refresh.onclick = () => { if (turnReviewEnabled()) void git.load(); };
    historyButton.onclick = () => selectChangesSource(view, false);
    gitButton.onclick = () => selectChangesSource(view, true);

    /** Switch the displayed projection without fetching another copy. */
    function select(index) {
      if (index === git.selected) return;
      const previous = buttons[git.selected];
      const next = buttons[index];
      previous.setAttribute('aria-selected', 'false');
      previous.tabIndex = -1;
      next.setAttribute('aria-selected', 'true');
      next.tabIndex = 0;
      git.selected = index;
      panel.setAttribute('aria-labelledby', next.id);
      if (git.result) paint();
    }
    buttons.forEach((button, i) => { button.onclick = () => select(i); });
    list.addEventListener('keydown', event => {
      const i = buttons.indexOf(event.target);
      if (i < 0 || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const index = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
        : (i + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
      select(index);
      buttons[index].focus();
    });
    return git;
  }

  /** Hide the inactive source without discarding the history's query or turn selection. */
  function selectChangesSource(view, useGit) {
    const git = view?.git;
    if (!git || git.active === useGit || !changesScopeActive(view) || (useGit && !turnReviewEnabled())) return;
    if (useGit) git.historyScroll = view.pane.scrollTop;
    else git.gitScroll = view.pane.scrollTop;
    git.active = useGit;
    git.historyButton.setAttribute('aria-pressed', String(!useGit));
    git.gitButton.setAttribute('aria-pressed', String(useGit));
    view.historyHead.hidden = view.list.hidden = useGit;
    git.toolbar.hidden = git.panel.hidden = !useGit;
    view.pane.scrollTop = useGit ? git.gitScroll : git.historyScroll;
    if (useGit && !git.result) void git.load();
  }

  /** Keep the legacy Git entry available when review is disabled or turned off live. */
  function syncChangesSources(view) {
    if (!view.legacyGit) return;
    const enabled = turnReviewEnabled();
    if (enabled === Boolean(view.git)) return;
    const focused = document.activeElement;
    view.legacyGit.el.hidden = enabled;
    if (enabled) {
      const git = view.git = createGitReview(view);
      view.head.prepend(git.sources);
      view.head.append(git.toolbar);
      view.pane.append(git.panel);
      if (view.legacyGit.el.contains(focused)) git.historyButton.focus({ preventScroll: true });
    } else {
      const git = view.git;
      const restoreFocus = [git.sources, git.toolbar, git.panel].some(el => el.contains(focused));
      selectChangesSource(view, false);
      git.result = null;
      view.git = null;
      git.sources.remove();
      git.toolbar.remove();
      git.panel.remove();
      if (restoreFocus) focusChangesHeading();
    }
  }

  /** Move keyboard focus to the panel heading after the review scope changes. */
  function focusChangesHeading() {
    const heading = changesView?.historyHead.querySelector('h2');
    if (!heading) return;
    heading.tabIndex = -1;
    heading.focus();
  }

  /** Open the recorded diff for a turn in the current conversation. */
  function showTurnReview(conversationId, turnId) {
    if (conversationId !== S.currentId || !turnReviewEnabled()) return;
    reviewTarget = { conversationId, project: H.project(), turnId };
    queueFileRestoreDetails(S.turns.find(turn => turn.id === turnId), { selected: true });
    show('changes');
    selectChangesSource(changesView, false);
    focusChangesHeading();
  }

  /** Clear the selected turn even when the changes panel is hidden. */
  function clearTurnReview(focus = false) {
    if (!reviewTarget) return;
    reviewTarget = null;
    if (tab === 'changes' && H.layout.rightOpen()) {
      const fileHadFocus = changesView?.list.contains(document.activeElement);
      renderChanges();
      if (focus || fileHadFocus) focusChangesHeading();
    }
  }

  /** Open a change card's exact turn and block, leaving review scope when needed. */
  function showChange(turnId, blockId, { focus = false } = {}) {
    if (reviewTarget?.turnId !== turnId) reviewTarget = null;
    fileOpen.set(fileKey(turnId, blockId), true);
    show('changes');
    selectChangesSource(changesView, false);
    const pane = $('pane-changes');
    const sel = `[data-turn-id="${CSS.escape(turnId)}"] details[data-block-id="${CSS.escape(blockId)}"]`;
    const el = pane.querySelector(sel);
    if (!el) return;
    el.open = true;
    el.scrollIntoView({ block: 'start' });
    if (focus) el.firstElementChild?.focus({ preventScroll: true });
    el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash');
  }

  /* ---------- files ---------- */
  let filesView = null, selected = '', activeUrl = '', previewSeq = 0;

  /** Check live conversation and project identity even while the next history is loading. */
  function filesScopeActive(view) {
    return filesView === view && view.conversationId === S.currentId && view.project === H.project();
  }

  /** Clear the old tree and preview only when the view no longer owns the active scope. */
  function discardFilesScope() {
    if (!filesView || filesScopeActive(filesView)) return;
    closePreview();
    filesView = null;
    $('pane-files').replaceChildren();
  }

  /** Refresh directory records within the current view, keeping its preview and controls mounted. */
  function renderFiles(forceReload) {
    discardFilesScope();
    if (!filesView) {
      const project = H.project();
      const tree = h('div', { class: 'tree', role: 'tree', 'aria-label': '项目文件' });
      const preview = h('div', { class: 'preview', id: 'file-preview', hidden: true });
      const refresh = h('button', { type: 'button', class: 'icon-btn xs', title: '刷新目录', 'aria-label': '刷新目录',
        onclick: () => renderFiles(true) }, icon('refresh'));
      filesView = { conversationId: S.currentId, project, tree, preview, epoch: 0, expanded: new Set(), offsets: new Map() };
      $('pane-files').replaceChildren(
        h('div', { class: 'pane-head' }, h('h2', { text: '项目文件' }),
          h('span', { class: 'pane-sub mono', title: project, text: project || '未选择项目' }), h('span', { class: 'grow' }), project ? refresh : null),
        h('div', { class: 'files-split' }, tree, preview));
      if (!project) { tree.append(emptyNote('先在输入框下方选择项目目录。')); return; }
    } else if (!forceReload) return;
    const view = filesView;
    view.tree.replaceChildren();
    void loadBranch(view, view.tree, '', 0, ++view.epoch);
  }

  /** Replace superseded directory results and restore pages already read in an expanded branch. */
  async function loadBranch(view, container, path, offset, epoch, through = view.offsets.get(path) ?? offset) {
    const current = () => filesScopeActive(view) && epoch === view.epoch && container.isConnected;
    if (!current()) return;
    const busy = h('div', { class: 'muted tree-busy', text: '正在读取…' });
    container.append(busy);
    try {
      const data = await H.api.explorer('list', { project: view.project, path, offset });
      if (!current()) return;
      for (const item of data.entries) {
        if (item.kind === 'folder') {
          const d = h('details', { class: 'tree-folder' });
          const children = h('div', { class: 'tree-children' });
          d.append(h('summary', { title: item.path }, icon('chevron-right', 'chev'), icon('folder'), h('span', { text: item.name })), children);
          d.open = view.expanded.has(item.path);
          let loaded = false;
          const load = () => {
            if (loaded) return;
            loaded = true;
            void loadBranch(view, children, item.path, 0, epoch);
          };
          d.addEventListener('toggle', () => {
            if (!current() || !d.isConnected) return;
            if (d.open) { view.expanded.add(item.path); load(); }
            else view.expanded.delete(item.path);
          });
          container.append(d);
          if (d.open) load();
        } else {
          const b = h('button', { type: 'button', class: 'tree-file' + (item.path === selected ? ' chosen' : ''), title: item.path, 'data-file': item.path }, icon('file'), h('span', { text: item.name }));
          b.addEventListener('click', () => openFile(view, item.path));
          container.append(b);
        }
      }
      if (!data.entries.length && !offset) container.append(h('div', { class: 'muted tree-busy', text: '空文件夹' }));
      const next = data.nextOffset;
      if (next != null && next <= through) {
        void loadBranch(view, container, path, next, epoch, through);
        return;
      }
      view.offsets.set(path, offset);
      if (next != null) {
        const more = h('button', { type: 'button', class: 'link-btn', text: '加载更多' });
        more.addEventListener('click', () => { more.remove(); void loadBranch(view, container, path, next, epoch); });
        container.append(more);
      }
    } catch (e) {
      if (!current()) return;
      const retry = h('button', { type: 'button', class: 'link-btn', text: '重新读取' });
      retry.addEventListener('click', () => { retry.parentElement?.remove(); void loadBranch(view, container, path, offset, epoch, through); });
      container.append(h('div', { class: 'tree-error' }, h('span', { class: 'field-error', text: e.message }), retry));
    } finally { busy.remove(); }
  }

  function forgetUrl() { if (activeUrl) URL.revokeObjectURL(activeUrl); activeUrl = ''; }
  // Relative references are resolved against the current project only, never the renderer origin.
  function projectPath(value) {
    const project=H.project()?.replaceAll('\\','/').replace(/\/+$/,'');
    if(!project||!value||value.length>4000||/[\0\r\n]/.test(value))return '';
    let path;
    try { path=decodeURIComponent(value.split(/[?#]/)[0]).replaceAll('\\','/'); } catch { return ''; }
    path=path.replace(/^file:\/\/\/(?=[A-Za-z]:)/i,'').replace(/^\/(?=[A-Za-z]:)/,'').replace(/^\.\/+/,'');
    const absolute=path.startsWith('/')||/^[A-Za-z]:/.test(path);
    if(absolute){
      const normalize=s=>/^[A-Za-z]:/.test(s)?s.toLowerCase():s;
      if(!normalize(path).startsWith(normalize(project)+'/'))return '';
      path=path.slice(project.length+1);
    }
    if(/[:\0\r\n]/.test(path)||path.split('/').some(part=>!part||part==='.'||part==='..'))return '';
    return path;
  }

  async function exportArtifact(path,view) {
    const inScope=()=>view.conversationId===S.currentId&&view.project===H.project();
    if(!view?.conversationId||!inScope())return;
    const blob=await H.api.download({conversation:view.conversationId,path});
    if(!inScope())return;
    const name=path.split('/').pop();
    if(window.harnessDesktop?.saveArtifact){
      const bytes=await blob.arrayBuffer();
      if(!inScope())return;
      if(await window.harnessDesktop.saveArtifact(name, bytes))H.toast('已保存文件','success');
      return;
    }
    const url=URL.createObjectURL(blob);
    const anchor=h('a',{href:url,download:name});
    anchor.click();
    setTimeout(()=>URL.revokeObjectURL(url),30000);
  }

  function openArtifact(raw,download=false) {
    const path=projectPath(raw);
    if(!path){H.toast('只可打开当前项目内的文件','error');return;}
    if(download) {
      const view={conversationId:S.currentId,project:H.project()};
      void exportArtifact(path,view).catch(e=>H.toast(e.message,'error'));
      return;
    }
    show('files');
    if(filesView)void openFile(filesView,path);
  }

  function closePreview() {
    previewSeq++;
    selected = '';
    forgetUrl();
    const panel = $('file-preview');
    if (panel) { panel.hidden = true; panel.replaceChildren(); }
    $('pane-files')?.querySelector('.tree-file.chosen')?.classList.remove('chosen');
  }
  function bytes(n) { return n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB'; }
  const EXT_LANG = { js: 'javascript', mjs: 'javascript', cjs: 'javascript', ts: 'typescript', tsx: 'typescript', jsx: 'javascript', json: 'json', md: 'markdown', css: 'css', html: 'xml', xml: 'xml', py: 'python', rs: 'rust', go: 'go', java: 'java', sh: 'bash', ps1: 'powershell', yml: 'yaml', yaml: 'yaml', toml: 'ini', sql: 'sql', c: 'c', h: 'c', cpp: 'cpp', cs: 'csharp' };

  /** Keep preview responses bound to the originating view and explicit file selection. */
  async function openFile(view, path, page = 1) {
    if (!filesScopeActive(view)) return;
    const { project, preview: panel, conversationId } = view;
    const mine = ++previewSeq;
    const current = () => mine === previewSeq && filesScopeActive(view);
    selected = path;
    forgetUrl();
    panel.hidden = false;
    const close = h('button', { type: 'button', class: 'icon-btn xs', title: '关闭预览', 'aria-label': '关闭预览', onclick: closePreview }, icon('x'));
    panel.replaceChildren(close, h('p', { class: 'muted', text: '正在读取文件…' }));
    for (const b of $('pane-files').querySelectorAll('.tree-file')) b.classList.toggle('chosen', b.dataset.file === path);
    try {
      const staticHtml = conversationId && /\.html?$/i.test(path);
      const file = staticHtml ? await H.api.explorer('html', { conversation: conversationId, path }) : await H.api.explorer('preview', { project, path });
      if (!current()) return;
      const actions = h('span', { class: 'preview-actions' });
      if(conversationId)actions.append(h('button',{type:'button',class:'icon-btn xs',title:'下载副本','aria-label':'下载副本',
        onclick:async event=>{
          const button=event.currentTarget;
          if(!current()||button.disabled)return;
          button.disabled=true;
          try{await exportArtifact(path,view);}catch(e){if(current())H.toast(e.message,'error');}
          finally{button.disabled=false;}
        }},icon('arrow-down')));
      const systemOpen = async mode => {
        if (!current()) return;
        try { await H.api.explorer('open', { project, path, mode }); } catch (e) { if (current()) H.toast(e.message, 'error'); }
      };
      if (file.native) actions.append(h('button', { type: 'button', class: 'icon-btn xs', title: '用本地应用打开', 'aria-label': '用本地应用打开', onclick: () => systemOpen('open') }, icon('external')));
      actions.append(h('button', { type: 'button', class: 'icon-btn xs', title: '在资源管理器中显示', 'aria-label': '在资源管理器中显示', onclick: () => systemOpen('reveal') }, icon('folder')));
      const display = h('div', { class: 'preview-body' });
      panel.replaceChildren(h('div', { class: 'preview-head' }, h('strong', { class: 'preview-name', text: file.name, title: file.path }), h('span', { class: 'muted', text: bytes(file.size || 0) }), h('span', { class: 'grow' }), actions, close), display);
      if (staticHtml) {
        display.append(file.jpeg ? h('img', { src: 'data:image/jpeg;base64,' + file.jpeg, alt: file.name + ' · 静态预览' }) : h('p',{class:'muted',text:file.notice}),
          h('details', {open:!file.jpeg}, h('summary', {text:'查看 HTML 源码'}), h('pre', {class:'file-text',text:file.text}),
            file.truncated ? h('p',{class:'muted',text:'源码预览已截短。'}) : null));
      } else if (file.inline && ['image', 'pdf', 'audio', 'video'].includes(file.kind)) {
        if (file.kind === 'pdf') {
          const prev = h('button', { type: 'button', class: 'btn sm', text: '上一页', disabled: page === 1, onclick: () => openFile(view, path, page - 1) });
          const next = h('button', { type: 'button', class: 'btn sm', text: '下一页', disabled: page >= file.pages, onclick: () => openFile(view, path, page + 1) });
          display.append(h('div', { class: 'pager' }, prev, h('span', { text: page + ' / ' + file.pages }), next));
        }
        const blob = await H.api.media({ project, path, page });
        if (!current()) return;
        const media = h(['audio', 'video'].includes(file.kind) ? file.kind : 'img');
        if (media.tagName === 'IMG') media.alt = file.name;
        else { media.controls = true; media.preload = 'metadata'; }
        activeUrl = URL.createObjectURL(blob);
        media.src = activeUrl;
        display.append(media);
      } else {
        const textContent = file.text ?? '此格式无法预览，可用本地应用打开。';
        const code = h('code', { text: textContent });
        const lang = EXT_LANG[String(file.name).split('.').pop().toLowerCase()];
        if (window.hljs && lang && hljs.getLanguage(lang) && textContent.length < 200000) {
          try { code.innerHTML = hljs.highlight(textContent, { language: lang, ignoreIllegals: true }).value; code.classList.add('hljs'); } catch { /* plain */ }
        }
        display.append(h('pre', { class: 'file-text' }, code));
        if (file.truncated) display.append(h('p', { class: 'muted', text: '预览已截短。' }));
      }
    } catch (e) {
      if (current()) panel.replaceChildren(close, h('p', { class: 'field-error', text: e.message }));
    }
  }

  /* ---------- agents ---------- */
  function agentBlocks() {
    const out = [];
    for (const t of S.turns) for (const b of t.blocks) if (b.kind === 'subagent') out.push({ turn: t, block: b });
    return out;
  }
  let agentDetailScope = '';

  let releaseJumps;
  // Watch the content as well as the pane. An expert card can expand or stream in place.
  function watchAgentScroll(pane) {
    releaseJumps?.();
    const detail = pane.lastElementChild;
    const jump = (end, label, text) => h('button', {
      type: 'button', class: 'agent-jump', title: label, 'aria-label': label,
      onclick() {
        pane.scrollTop = end ? pane.scrollHeight : 0;
        update();
        if (this.hidden) (end ? up : down).focus({ preventScroll: true });
      }
    }, icon(end ? 'arrow-down' : 'arrow-up'), h('span', { text }));
    const up = jump(false, '回到子代理顶部', '回顶部');
    const down = jump(true, '跳到最新记录', '到末尾');
    const nav = h('div', { class: 'agent-jumps', 'data-ui-label': 'true', hidden: true }, up, down);
    pane.append(nav);
    function update() {
      // Do not let the controls themselves create an overflow after collapsing a report.
      const overflow = pane.scrollHeight - nav.offsetHeight - pane.clientHeight;
      nav.hidden = !pane.clientHeight || overflow <= 1;
      up.hidden = nav.hidden || pane.scrollTop <= 1;
      down.hidden = nav.hidden || pane.scrollHeight - pane.clientHeight - pane.scrollTop <= 1;
    }
    const resize = new ResizeObserver(update);
    resize.observe(pane);
    resize.observe(detail);
    pane.addEventListener('scroll', update, { passive: true });
    releaseJumps = () => {
      resize.disconnect();
      pane.removeEventListener('scroll', update);
      releaseJumps = null;
    };
    update();
  }

  /** Match both turn and block when an agent is opened from a run or a chat card. */
  function renderAgents() {
    const pane = $('pane-agents');
    const items = agentBlocks();
    const focus = agentFocus && items.find(i => i.block.id === agentFocus.blockId &&
      (!agentFocus.turnId || i.turn.id === agentFocus.turnId));
    const expert = focus && H.expertCardEnabled(focus.block);
    const key = JSON.stringify([S.currentId, agentFocus, Boolean(expert), items.map(({ block: b }) => [b.id, b.status, b.summary, b.childTurns])]);
    if (expert) {
      const { turn, block } = focus;
      const scope = fileKey(turn.id, block.id);
      const ctx = { running: block.status === 'running', turnId: turn.id, conversationId: turn.conversationId, agentPanel: true };
      if (agentDetailScope === scope && H.patchExpertCard(pane.querySelector(':scope > .expert-card'), block, ctx)) return;
      agentDetailScope = scope;
      sig.agents = '';
      const focused = pane.contains(document.activeElement);
      const back = agentBackButton();
      pane.replaceChildren(h('div', { class: 'pane-head' }, back, h('h2', { text: '子代理详情' })), H.renderBlock(block, ctx));
      pane.scrollTop = 0;
      watchAgentScroll(pane);
      if (focused) back.focus({ preventScroll: true });
      return;
    }
    agentDetailScope = '';
    if (key === sig.agents) return;
    sig.agents = key;
    const scroll = pane.scrollTop;
    if (focus) {
      const b = focus.block;
      const back = agentBackButton();
      const kids = h('div', { class: 'blocks nested' });
      const ctx = { running: b.status === 'running', turnId: focus.turn.id, nested: true };
      for (const k of b.childTurns || []) kids.append(H.renderBlock(k, ctx));
      if (!(b.childTurns || []).length) kids.append(emptyNote(b.status === 'running' ? '子代理正在启动…' : '没有记录到过程。'));
      pane.replaceChildren(
        h('div', { class: 'pane-head' }, back, h('h2', { text: b.agentType || '子代理' }), h('span', { class: 'pill st-' + b.status }, b.status === 'running' ? h('span', { class: 'spin' }) : null, H.AGENT_STATUS[b.status] || b.status)),
        h('div', { class: 'agent-detail' },
          h('p', { class: 'agent-desc-full', text: b.description || '' }),
          h('div', { class: 'agent-meta', text: [H.agentSteps(b) + ' 个步骤', b.modelId].filter(Boolean).join(' · ') }),
          H.agentModelFacts(b, 'p'),
          b.abilities?.length ? h('p', { class: 'agent-meta', text: agentRoute(b) }) : null,
          kids,
          b.summary ? h('div', { class: 'agent-final' }, h('div', { class: 'field-label', text: '结果' }), H.markdown(b.summary)) : null));
      watchAgentScroll(pane);
      pane.scrollTop = scroll;
      return;
    }
    releaseJumps?.();
    agentFocus = null;
    pane.replaceChildren(h('div', { class: 'pane-head' }, h('h2', { text: '子代理' }), items.length ? h('span', { class: 'pane-sub', text: items.length + ' 个' }) : null));
    if (!items.length) { pane.append(emptyNote('模型派出的子代理会出现在这里。')); return; }
    for (const { turn, block: b } of [...items].reverse()) {
      const row = h('button', { type: 'button', class: 'agent-row st-' + b.status },
        h('span', { class: 'agent-row-head' }, icon('bot'), h('span', { class: 'agent-type', text: b.agentType || '子代理' }), h('span', { class: 'grow' }),
          h('span', { class: 'pill st-' + b.status }, b.status === 'running' ? h('span', { class: 'spin' }) : null, H.AGENT_STATUS[b.status] || b.status)),
        h('span', { class: 'agent-row-desc', text: b.abilities?.length ? agentRoute(b) : b.description || '', title: agentRoute(b) }),
        h('span', { class: 'agent-meta', text: H.agentSteps(b) + ' 个步骤' + (b.modelId ? ' · ' + b.modelId : '') }));
      row.addEventListener('click', () => { agentFocus = { blockId: b.id, turnId: turn.id }; render(true); });
      pane.append(row);
    }
    pane.scrollTop = scroll;
  }
  /** Return from an agent transcript to the existing agent list. */
  function agentRoute(b) {
    const proof = b.hostReceipt;
    const status = proof ? '已核验 ' + proof.checks.length + ' 项 · ' + proof.id.slice(0, 10)
      : b.status === 'completed' ? '候选待核' : '';
    return [b.abilities?.map(a => a.name).join(' + '), b.modelId, b.thinking, b.delegation?.reason, status].filter(Boolean).join(' · ');
  }

  function agentBackButton() {
    return h('button', { type: 'button', class: 'icon-btn xs', title: '返回列表', 'aria-label': '返回子代理列表',
      onclick: () => { agentFocus = null; render(true); } }, icon('chevron-left'));
  }

  /** Open an agent by its block and, when known, its owning turn. */
  function showAgent(blockId, turnId) { agentFocus = { blockId, turnId }; show('agents'); }

  /* ---------- todo ---------- */
  function renderTodo() {
    const pane = $('pane-todo');
    if (monitorEnabled()) { renderMonitor(pane); return; }
    const lostMonitorFocus = monitorView?.root.contains(document.activeElement);
    monitorView = null;
    let latest = null;
    for (const t of S.turns) for (const b of t.blocks) if (b.kind === 'todo') latest = b;
    const key = JSON.stringify(['todo', S.currentId, latest]);
    if (key === sig.todo) return;
    sig.todo = key;
    const items = latest ? latest.items || [] : [];
    const done = items.filter(i => i.status === 'completed').length;
    pane.replaceChildren(h('div', { class: 'pane-head' }, h('h2', { text: '待办' }), latest ? h('span', { class: 'pane-sub', text: `${done}/${items.length} 已完成` }) : null));
    if (lostMonitorFocus) $('tab-todo').focus({ preventScroll: true });
    if (!latest) { pane.append(emptyNote('模型用 todo_write 记录计划后，这里显示最新的清单。')); return; }
    const bar = h('div', { class: 'progress' }, h('span', { class: 'progress-fill' }));
    bar.firstChild.style.width = (items.length ? Math.round(done / items.length * 100) : 0) + '%';
    pane.append(bar, H.todoFlow(items));
  }

  let monitorView = null;
  const monitorSections = { todo: '待办', decisions: '待你决策', steps: '子代理和后台步骤', products: '产物与改动', verification: '验证证据' };

  /** Anchor the monitor to a running turn, or to the last visible turn when idle. */
  function monitorTurn() {
    const turns = S.turns.filter(t => t.conversationId === S.currentId && !t.hidden);
    return turns.findLast(t => t.status === 'running') ?? turns.at(-1);
  }

  /** Project the host's block records without inferring progress from prose or tool results. */
  function monitorRecords(turn, todo) {
    const groups = { todo: [], decisions: [], steps: [], products: [], verification: [] };
    if (!turn) return groups;
    if (todo?.items?.length) groups.todo.push({ id: todo.id, label: '定位待办',
      status: `${todo.items.filter(item => item.status === 'completed').length}/${todo.items.length} 已完成` });
    for (const b of turn.blocks) {
      if (b.kind === 'approval' && b.decision === 'pending') {
        groups.decisions.push({ id: b.id, label: '待审批：' + (b.summary || b.toolName) });
      } else if (b.kind === 'question' && turn.status === 'running' && b.answer === undefined && !b.cancelled) {
        groups.decisions.push({ id: b.id, label: '待回答：' + b.question });
      } else if (b.kind === 'subagent') {
        groups.steps.push({ id: b.id, action: 'agent', label: b.abilities?.length ? agentRoute(b) : b.description || b.agentType || '子代理', status: H.AGENT_STATUS[b.status] });
      } else if (b.kind === 'tool' && b.name === 'background_shell') {
        const status = { running: '调用中', done: '调用完成', error: '调用失败', denied: '调用被拒绝' }[b.status];
        groups.steps.push({ id: b.id, label: `后台 · ${b.args?.command || b.args?.id || b.name}`, status });
      } else if (b.kind === 'change' && b.change?.path) {
        groups.products.push({ id: b.id, action: 'change', label: b.change.path, status: b.change.reverted || turn.undone ? '已还原' : '' });
      } else if (b.kind === 'video_preview') {
        groups.products.push({ id: b.id, label: b.title || b.video || b.contactSheet || '视频记录' });
      }
    }
    const verification = turn.verification;
    const verdict = H.verificationLabels[verification?.state];
    if (turn.status !== 'running' && (verdict || verification?.checks?.length)) {
      groups.verification.push({ id: 'verification-evidence', label: verdict || '查看已记录的命令' });
    }
    return groups;
  }

  /** Open existing targets only while the rendered scope is still current. */
  function openMonitorEntry(turn, entry) {
    if (!monitorEnabled() || S.currentId !== turn.conversationId || monitorTurn()?.id !== turn.id) return;
    if (entry.action === 'change') showChange(turn.id, entry.id, { focus: true });
    else if (entry.action === 'agent') {
      showAgent(entry.id, turn.id);
      $('pane-agents').querySelector('.pane-head button')?.focus({ preventScroll: true });
    } else H.focusTurnBlock?.(turn.id, entry.id);
  }

  /** Reconcile only the changed rows, retaining a focused button across SSE updates. */
  function paintMonitorRows(group, entries, turn, heading) {
    const { section, list, rows } = group;
    const active = document.activeElement;
    let removedFocus = false;
    const ids = new Set(entries.map(entry => entry.id));
    for (const [id, row] of rows) {
      if (ids.has(id)) continue;
      removedFocus ||= row.button === active;
      row.el.remove();
      rows.delete(id);
    }
    for (const [index, entry] of entries.entries()) {
      let row = rows.get(entry.id);
      if (!row) {
        const label = h('span', { class: 'run-entry-label' });
        const status = h('span', { class: 'run-entry-status' });
        const button = h('button', { class: 'run-entry', type: 'button',
          onclick: () => openMonitorEntry(turn, row.entry) }, label, status);
        row = { el: h('li', {}, button), button, label, status };
        rows.set(entry.id, row);
      }
      row.entry = entry;
      if (row.label.textContent !== entry.label) row.label.textContent = entry.label;
      const status = entry.status ?? '';
      if (row.status.textContent !== status) row.status.textContent = status;
      row.status.hidden = !status;
      const before = list.children[index] ?? null;
      if (before === row.el) continue;
      if (row.el.parentNode === list && list.moveBefore) list.moveBefore(row.el, before);
      else list.insertBefore(row.el, before);
    }
    section.hidden = !entries.length;
    if (removedFocus) (list.querySelector('button') ?? heading).focus({ preventScroll: true });
    else if (list.contains(active) && active !== document.activeElement) active.focus({ preventScroll: true });
  }

  /** Reuse the pane header, grouped lists and todo rendering within the same run. */
  function renderMonitor(pane) {
    const turn = monitorTurn();
    const scope = fileKey(turn?.id, 'monitor');
    if (monitorView?.scope !== scope) {
      const focused = pane.contains(document.activeElement);
      const heading = h('h2', { text: '运行', tabindex: '-1' });
      const anchor = h('span', { class: 'pane-sub' });
      const goal = h('p', { class: 'run-goal' });
      const empty = emptyNote(turn ? '本轮还没有运行记录。' : '当前对话还没有轮次。');
      const todos = h('div');
      const groups = {};
      for (const [name, label] of Object.entries(monitorSections)) {
        const list = h('ul', { class: 'run-entries' });
        const section = h('section', { class: 'run-section', hidden: true }, h('h3', { text: label }), list, name === 'todo' ? todos : null);
        groups[name] = { section, list, rows: new Map() };
      }
      const root = h('div', { class: 'run-monitor' }, goal, empty, Object.values(groups).map(group => group.section));
      pane.replaceChildren(h('div', { class: 'pane-head' }, heading, anchor), root);
      monitorView = { scope, heading, anchor, root, goal, empty, todos, groups };
      sig.todo = '';
      if (focused) heading.focus({ preventScroll: true });
    }
    const view = monitorView;
    const text = turn?.userText ?? '';
    if (view.goal.textContent !== text) view.goal.textContent = text;
    view.goal.hidden = !text.trim();
    const anchor = turn ? turn.status === 'running' ? '当前轮次' : '最近一轮' : '';
    if (view.anchor.textContent !== anchor) view.anchor.textContent = anchor;
    const todo = turn?.blocks.findLast(b => b.kind === 'todo');
    const entries = monitorRecords(turn, todo);
    const items = todo?.items ?? [];
    const todoKey = JSON.stringify(items);
    if (view.todoKey !== todoKey) {
      view.todoKey = todoKey;
      view.todos.replaceChildren(H.todoList(items));
    }
    view.empty.hidden = !view.goal.hidden || Object.values(entries).some(group => group.length);
    for (const [name, group] of Object.entries(view.groups)) paintMonitorRows(group, entries[name], turn, view.heading);
  }

  /* ---------- research ---------- */
  let researchView = null;
  function renderResearch() {
    const pane = $('pane-research');
    if (!S.currentId) { researchView = null; pane.replaceChildren(emptyNote('打开一个对话后，这里显示它的调研验收记录。')); return; }
    if (!researchView || researchView.conversationId !== S.currentId) {
      researchView = H.research.createView(pane, S.currentId);
      void researchView.load();
    }
  }

  /** Reset panel state on navigation and discard review scope from another conversation. */
  function reset() {
    if (reviewTarget?.conversationId !== S.currentId) reviewTarget = null;
    discardFilesScope();
    discardChangesScope();
    releaseJumps?.();
    agentDetailScope = '';
    agentFocus = null;
    researchView = null;
    sig.changes = sig.agents = sig.todo = '';
    refresh();
  }

  H.panels = { projectPath, openArtifact, init, show, refresh, showChange, showTurnReview, clearTurnReview, showAgent, reset, closePreview, current: () => tab };
})();
