/* Left sidebar: grouped conversation list, search, and per-conversation actions. */
(() => {
  'use strict';
  const H = window.H, h = H.h, S = H.state, fmt = H.fmt, icon = H.icon;
  const STATUS = { running: '运行中', 'awaiting-approval': '等待确认', 'awaiting-answer': '等待回答', error: '出错', idle: '' };
  const VIEW_STATUS = {
    running: '进行中', 'awaiting-approval': '等你决定 · 待审批', 'awaiting-answer': '等你决定 · 待回答',
    done: '已完成', error: '错误',
  };
  let list, search, query = '', hits = [], hitsFor = '', timer = 0, seq = 0, showArchived = false, raf = 0, renaming = false;
  let statusRefresh = 0, observedConversations, statusFlag = false;
  const collapsed = new Set(JSON.parse(localStorage.getItem('zh.v2.collapsed') || '[]'));
  const enhancedStatuses = settings => settings?.features?.conversationStatus === true;

  // The list is clipped and re-rendered during streaming. Keep just one preview outside it.
  let peek, peekTimer;
  function hidePreview() {
    clearTimeout(peekTimer);
    peek?.remove();
    peek = null;
  }
  function previewRow(row, delay) {
    hidePreview();
    peekTimer = setTimeout(() => {
      if (!row.isConnected || row.querySelector('input') || renaming) return;
      const bounds = row.getBoundingClientRect();
      peek = h('div', { class: 'conv-preview', 'aria-hidden':'true', text:row.getAttribute('aria-label') });
      document.body.append(peek);
      peek.style.left = Math.max(8, Math.min(bounds.right + 6, innerWidth - peek.offsetWidth - 8)) + 'px';
      peek.style.top = Math.max(8, Math.min(bounds.top, innerHeight - peek.offsetHeight - 8)) + 'px';
    }, delay);
  }

  function init() {
    list = document.getElementById('conv-list');
    search = document.getElementById('search');
    window.addEventListener('harness:event', onStatusSettings);
    list.addEventListener('scroll', hidePreview);
    window.addEventListener('resize', hidePreview);
    window.addEventListener('blur', hidePreview);
    document.addEventListener('pointerdown', hidePreview, true);
    document.addEventListener('keydown', hidePreview, true);
    window.addEventListener('vernier-language', schedule);
    search.addEventListener('input', onSearch);
    search.addEventListener('keydown', e => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape' && search.value) { e.preventDefault(); e.stopPropagation(); search.value = ''; onSearch(); }
      if (e.key === 'ArrowDown') { e.preventDefault(); list.querySelector('.conv')?.focus(); }
    });
    document.getElementById('btn-new').addEventListener('click', () => H.actions.newChat());
    const sidebar = document.getElementById('sidebar');
    const hasFiles = e => [...(e.dataTransfer?.types || [])].includes('Files');
    sidebar.addEventListener('dragover', e => { if (!hasFiles(e)) return; e.preventDefault(); sidebar.classList.add('drop-project'); });
    sidebar.addEventListener('dragleave', e => { if (!sidebar.contains(e.relatedTarget)) sidebar.classList.remove('drop-project'); });
    sidebar.addEventListener('drop', e => {
      sidebar.classList.remove('drop-project');
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      const dropped = H.projects.dropEntries(e.dataTransfer);
      if (!dropped.folders.length && !dropped.unknownFolders) { H.toast('请拖入文件夹来添加项目', 'warning'); return; }
      void H.projects.onFolderDrop(dropped.folders, 'sidebar', dropped.unknownFolders);
    });
    list.addEventListener('keydown', e => {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      const items = [...list.querySelectorAll('.conv')];
      const i = items.indexOf(document.activeElement);
      if (i < 0) return;
      e.preventDefault();
      const next = items[i + (e.key === 'ArrowDown' ? 1 : -1)];
      if (next) next.focus(); else if (e.key === 'ArrowUp') search.focus();
    });
  }

  function onSearch() {
    query = search.value.trim();
    render();
    clearTimeout(timer);
    const mine = ++seq;
    if (query.length < 2) { hits = []; hitsFor = ''; return; }
    const term = query;
    timer = setTimeout(async () => {
      try {
        const r = await H.api.search(term);
        if (mine !== seq) return;
        hits = r.hits || []; hitsFor = term;
        render();
      } catch { /* keep local results */ }
    }, 250);
  }

  function schedule() {
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; render(); });
  }

  /** Refresh cached status on a flag change, leaving newer stream events and local metadata in place. */
  function onStatusSettings({ detail: event }) {
    if (event?.type !== 'settings') return;
    const enabled = enhancedStatuses(event.settings);
    // The settings POST and its stream event can reach the page in either order.
    if (enabled === statusFlag) return;
    statusFlag = enabled;
    const refresh = ++statusRefresh;
    for (const [id, { statusView, ...record }] of S.convs) {
      if (statusView) S.convs.set(id, record);
    }
    schedule();
    if (!enabled) return;
    const before = new Map(S.convs);
    void H.api.bootstrap().then(({ conversations }) => {
      if (refresh !== statusRefresh || !enhancedStatuses(S.settings)) return;
      for (const { id, statusView } of conversations || []) {
        const current = S.convs.get(id);
        if (statusView && current && current === before.get(id)) S.convs.set(id, { ...current, statusView });
      }
      schedule();
    }).catch(() => { /* Future conversation events or stream resync will refresh status. */ });
  }

  function groupEl(key, label, title, items, extra, project) {
    const isCollapsed = collapsed.has(key) && !query;
    const markers = [];
    if (isCollapsed) {
      if (items.some(row => row.getAttribute('aria-current') === 'page')) {
        markers.push(h('span', { class: 'group-status st-current', text: '当前' }));
      }
      const enhanced = enhancedStatuses(S.settings);
      const statuses = ['running', 'awaiting-approval', 'awaiting-answer'];
      if (enhanced) statuses.push('done', 'error');
      for (const status of statuses) {
        const count = items.filter(row => row.dataset.status === status
          || (status === 'awaiting-approval' && row.dataset.dualDecision === 'true')).length;
        const label = (enhanced ? VIEW_STATUS : STATUS)[status];
        if (count) markers.push(h('span', { class: 'group-status st-' + status, text: `${label} ${count}` }));
      }
    }
    const toggle = h('button', { type: 'button', class: 'group-toggle', dataset: { groupKey: key }, title: title || label,
      'aria-expanded': String(!isCollapsed), 'aria-disabled': query ? 'true' : null },
    icon('chevron-right', 'chev'), project ? icon('folder', 'group-folder') : null,
    h('span', { class: 'group-label', text: label }), h('span', { class: 'group-count', text: String(project?.items.length ?? items.length) }), markers);
    toggle.addEventListener('click', () => {
      if (query) return;
      if (project) S.selectedProject = project.path;
      if (collapsed.has(key)) collapsed.delete(key); else collapsed.add(key);
      localStorage.setItem('zh.v2.collapsed', JSON.stringify([...collapsed]));
      render();
    });
    const group = h('section', { class: 'group' + (isCollapsed ? ' collapsed' : '') }, h('div', { class: 'group-head' }, toggle, extra));
    if (!isCollapsed) group.append(h('div', { class: 'group-items' }, items));
    return group;
  }

  function replaceList(out) {
    const focused = document.activeElement;
    const id = focused?.closest('.conv')?.dataset.id;
    const groupKey = focused?.dataset.groupKey;
    hidePreview();
    list.replaceChildren(...out);
    if (id) {
      const row = list.querySelector(`.conv[data-id="${CSS.escape(id)}"]`);
      (focused.matches('.conv-more') ? row?.querySelector('.conv-more') : row)?.focus({ preventScroll: true });
    } else if (groupKey) {
      list.querySelector(`[data-group-key="${CSS.escape(groupKey)}"]`)?.focus({ preventScroll: true });
    }
  }

  function render() {
    if (!list || renaming) return;
    if (observedConversations !== S.convs) {
      observedConversations = S.convs;
      statusFlag = enhancedStatuses(S.settings);
    }
    if (H.assistant?.active()) { replaceList(H.assistant.listView({ item, groupEl, query })); return; }
    const all = [...S.convs.values()].filter(c => !H.assistant?.isAssistant(c)).sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    const q = query.toLowerCase();
    const match = c => !q || String(c.sidebarTitle || '').toLowerCase().includes(q) || String(c.title || '').toLowerCase().includes(q) || String(c.project || '').toLowerCase().includes(q);
    const visible = all.filter(c => !c.archived && match(c));
    const out = [];

    if (q && hitsFor === query && hits.length) {
      out.push(groupEl('hits', '消息匹配', '', hits.slice(0, 20).map(hitItem)));
    }
    const pinned = visible.filter(c => c.pinned);
    if (pinned.length) out.push(groupEl('pinned', '置顶', '', pinned.map(c => item(c, true))));
    const addProject = h('button', { type: 'button', class: 'icon-btn xs projects-add', title: '添加项目（也可以把文件夹拖到这里）', 'aria-label': '添加项目' }, icon('plus'));
    addProject.addEventListener('click', async () => { const p = await H.projects.add(); if (p) H.actions.newChat(p.path); });
    out.push(h('div', { class: 'projects-head' }, h('span', { class: 'projects-title', text: '项目' }), addProject));
    const groups = H.projectsLogic.sidebarGroups(S.projects, visible.filter(c => !c.pinned))
      .filter(g => g.items.length || !q || String(g.name).toLowerCase().includes(q) || String(g.path).toLowerCase().includes(q));
    for (const g of groups) {
      const add = h('button', { type: 'button', class: 'icon-btn xs group-add', title: '在此项目新建对话', 'aria-label': '在此项目新建对话' }, icon('plus'));
      add.addEventListener('click', () => H.actions.newChat(g.path));
      const more = h('button', { type: 'button', class: 'icon-btn xs group-add group-more', title: '项目操作', 'aria-label': '项目操作' }, icon('more'));
      more.addEventListener('click', e => { e.stopPropagation(); H.menu(more, H.projects.menuItems(g)); });
      const el = groupEl('p:' + g.path, g.name, g.path, g.items.length ? byDate(g.items) : [h('p', { class: 'group-empty', text: '还没有对话' })], h('span', { class: 'group-actions' }, add, more), g);
      el.classList.add('project-group');
      if (g.project?.pinned) el.classList.add('pinned-project');
      if (H.projectsLogic.samePath(g.path, S.selectedProject)) el.classList.add('selected-project');
      el.addEventListener('contextmenu', e => { e.preventDefault(); H.menu(more, H.projects.menuItems(g)); });
      out.push(el);
    }
    const archived = all.filter(c => c.archived && match(c));
    if (archived.length) {
      const toggle = h('button', { type: 'button', class: 'archived-toggle', dataset: { groupKey: 'archived-toggle' }, 'aria-expanded': String(showArchived) },
        icon('archive'), h('span', { text: (showArchived ? '收起已归档' : '已归档') + `（${archived.length}）` }));
      toggle.addEventListener('click', () => { showArchived = !showArchived; render(); });
      out.push(toggle);
      if (showArchived) out.push(h('div', { class: 'group-items archived' }, archived.map(item)));
    }
    if (!visible.length && !(q && hits.length) && !(S.projects || []).length) out.push(h('p', { class: 'list-empty', text: q ? '没有匹配的对话' : '暂无项目' }));
    replaceList(out);
  }

  function item(c, showProject = false) {
    const display = H.displayTitle(c.sidebarTitle || c.title);
    const original = H.displayTitle(c.title);
    const active = c.id === S.currentId;
    const enhanced = enhancedStatuses(S.settings);
    const view = enhanced ? c.statusView : null;
    const paused = active && H.stopLabel?.(S.turns?.at(-1))==='已暂停';
    const blocked = c.assessment?.blocked && !['running','awaiting-answer','awaiting-approval','error'].includes(view?.kind ?? c.lastStatus);
    const status = blocked ? 'blocked' : paused ? 'paused' : view?.kind ?? (Object.hasOwn(STATUS, c.lastStatus) ? c.lastStatus : 'idle');
    const dualDecision = status === 'awaiting-answer' && view?.decisions?.some(decision => decision.kind === 'approval');
    const delivery = c.assessment && ['idle','done'].includes(status)
      ? c.assessment.verification === 'failed' ? '验收失败' : c.assessment.verification === 'verified' ? '已核验'
        : c.assessment.delivered ? '已回答 · 未独立核验' : '未交付 · 未验收'
      : '';
    const statusLabel = delivery || (blocked ? '受阻 ' + c.assessment.blocked + ' 项' : paused ? '已暂停' : dualDecision ? '等你决定 · 待审批、待回答' : (enhanced ? VIEW_STATUS : STATUS)[status]);
    const language = x => H.locale?.text(x) || x;
    const short = blocked ? '受阻 ' + c.assessment.blocked : dualDecision ? '审批/回答'
      : enhanced && status === 'awaiting-approval' ? '待审批' : enhanced && status === 'awaiting-answer' ? '待回答'
      : delivery && delivery !== '验收失败' ? '' : statusLabel;
    const detail = [display, original !== display && original, showProject && c.project,
      [language(statusLabel), fmt.rel(c.updatedAt)].filter(Boolean).join(' · '),
      blocked && c.assessment.reasons?.join('\n')].filter(Boolean).join('\n');
    const el = h('div', {
      class: 'conv' + (active ? ' active' : '') + (c.unread && !active ? ' unread' : '') + (c.archived ? ' is-archived' : ''),
      role: 'button', tabindex: '0', 'data-id': c.id, 'data-status': status, 'data-dual-decision': dualDecision ? 'true' : null,
      'aria-label':detail, 'aria-current': active ? 'page' : null,
    });
    el.addEventListener('pointerenter', e => { if (e.pointerType !== 'touch') previewRow(el, 400); });
    el.addEventListener('pointerleave', hidePreview);
    el.addEventListener('focus', () => { if (el.matches(':focus-visible')) previewRow(el, 0); });
    el.addEventListener('blur', hidePreview);
    const origin = String(c.origin || '');
    const tag = origin.startsWith('cron:') ? '定时' : origin.startsWith('bot:') ? '机器人' : '';
    const more = h('button', { type: 'button', class: 'icon-btn xs conv-more', 'aria-label': '更多操作', title: '更多操作' }, icon('more'));
    H.append(el,
      h('span', { class: 'conv-dot st-' + status, 'aria-hidden': 'true' }),
      h('span', { class: 'conv-title' }, h('span', { class: 'conv-caption', text: display })),
      h('span', { class: 'conv-meta' },
      showProject && c.project ? h('span', { class: 'conv-project', text: fmt.base(c.project) }) : null,
      short ? h('span', { class: 'conv-status st-' + status, text:language(short) }) : null,
      tag ? h('span', { class: 'conv-tag', text: tag }) : null,
      h('span', { class: 'conv-time', text: fmt.rel(c.updatedAt) })),
      more);
    el.addEventListener('click', e => { if (!more.contains(e.target) && !e.target.closest('input')) H.actions.open(c.id); });
    el.addEventListener('keydown', e => {
      if (e.target !== el || e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); H.actions.open(c.id); }
      else if (e.key === 'F2') { e.preventDefault(); rename(el, c); }
      else if (e.key === 'Delete') { e.preventDefault(); remove(c); }
    });
    // Measure after hover controls occupy their space. Never animate short titles.
    const caption=el.querySelector('.conv-caption');
    let motion;
    function stopTitle(){motion?.cancel();motion=undefined;}
    function rollTitle(){
      stopTitle();
      if (!caption.isConnected || !caption.animate || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
      const full=original.length>display.length ? original : display;
      caption.textContent=full;
      const distance=caption.scrollWidth-caption.parentElement.clientWidth;
      if(distance<2)return;
      const travel=Math.max(1900,distance*27), period=travel+2300;
      motion=caption.animate([{transform:'translateX(0)'},{transform:'translateX(0)',offset:850/period},
        {transform:'translateX(-'+distance+'px)',offset:(travel+850)/period},{transform:'translateX(-'+distance+'px)'}],
        {duration:period,iterations:Infinity,direction:'alternate'});
    }
    function resetTitle(){stopTitle();caption.textContent=display;}
    el.addEventListener('pointerenter',e=>{if(e.pointerType!=='touch')rollTitle();});
    el.addEventListener('pointerleave',resetTitle);
    el.addEventListener('focus',()=>{if(el.matches(':focus-visible'))rollTitle();});
    el.addEventListener('blur',resetTitle);
    const openMenu = anchor => H.menu(anchor, [
      { label: '在新会话中接续…', icon: 'arrow-up', onSelect: () => continueInNew(c) },
      { label: '复制会话 ID', hint: 'copy-session-id', icon: 'copy', onSelect: () => H.copy(c.id) },
      { label: '导出会话文字…', icon: 'folder', onSelect: () => exportText(c.id) },
      { label: '重命名', icon: 'edit', hint: 'F2', onSelect: () => rename(el, c) },
      { label: c.pinned ? '取消置顶' : '置顶', icon: 'pin', onSelect: () => H.actions.patch(c.id, { pinned: !c.pinned }) },
      { label: c.archived ? '取消归档' : '归档', icon: 'archive', onSelect: () => H.actions.patch(c.id, { archived: !c.archived }) },
      '-',
      { label: '删除', icon: 'trash', danger: true, hint: 'Del', onSelect: () => remove(c) },
    ]);
    more.addEventListener('click', e => { e.stopPropagation(); openMenu(more); });
    el.addEventListener('contextmenu', e => { e.preventDefault(); openMenu(more); });
    return el;
  }

  async function continueInNew(c) {
    try {
      const previous=S.currentId, packet=await H.api.handoff(c.id);
      if(previous!==S.currentId)return;
      const content=h('textarea',{class:'handoff-text','aria-label':'接续内容',value:packet.brief,spellcheck:false});
      const save=h('button',{type:'button',class:'btn sm',text:'保存为 Markdown'});
      save.onclick=()=>{
        const url=URL.createObjectURL(new Blob([content.value],{type:'text/markdown;charset=utf-8'}));
        const a=document.createElement('a');a.href=url;a.download='VERNIER-接续.md';a.click();
        setTimeout(()=>URL.revokeObjectURL(url),60000);
      };
      const body=h('div',{class:'handoff-preview'},
        h('div',{class:'row'},h('strong',{text:packet.count+' 轮 · '+packet.pending+' 项待办'}),save),
        h('div',{class:'muted',text:packet.project}),content,
        h('small',{text:'可编辑上方文字。将它保存为新会话背景，不复制附件、权限或审批。确认后仍需发送继续指令。'}));
      if(!await H.confirm({title:'在新会话中接续',body,ok:'创建并带入草稿'}))return;
      if(!content.value.trim()||content.value.length>24000)throw Error('接续内容应为 1 至 24000 字');
      if(previous!==S.currentId)throw Error('已切换会话，请重新预览');
      const next=await H.api.continueInNew(c.id,{stamp:packet.stamp,brief:content.value.trim(),
        modelId:c.modelId&&S.models.some(m=>m.id===c.modelId)?c.modelId:null});
      S.convs.set(next.id,next);H.sidebar.schedule();
      if(previous!==S.currentId)throw Error('已切换会话，未覆盖当前草稿');
      await H.actions.open(next.id);
      if(S.currentId!==next.id||!H.composer.isEmpty())throw Error('未覆盖现有草稿');
      H.composer.setText('请依据交接记录继续原任务，以最近一次用户修正为准。');
      H.composer.focus();
    }catch(e){H.toast(e.message,'error');}
  }

  async function exportText(id) {
    try {
      const bundle = await H.api.exportTranscript(id);
      if (window.harnessDesktop?.saveTranscript) {
        await window.harnessDesktop.saveTranscript(id, JSON.stringify(bundle));
        return;
      }
      const url = URL.createObjectURL(new Blob([JSON.stringify(bundle)], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url; link.download = `conversation-${id}.json`; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (e) { H.toast(e.message, 'error'); }
  }

  function byDate(items) {
    const date = new Date();
    // Compare local calendar days, including daylight-saving transitions.
    const midnight = d => Date.UTC(d.getFullYear(),d.getMonth(),d.getDate());
    const today=midnight(date);
    let last;
    return items.flatMap(c=>{
      const days=(today-midnight(new Date(c.updatedAt)))/86400000;
      const label=days<=0?'今天':days===1?'昨天':days<7?'最近一周':'更早';
      const row=item(c);
      if(label===last || items.length<3)return [row];
      last=label;
      return [h('div',{class:'recent-date',text:label}),row];
    });
  }

  function hitItem(hit) {
    const snippet = String(hit.snippet || '').replace(/<[^>]*>/g, '');
    const el = h('div', { class: 'conv hit', role: 'button', tabindex: '0', title: hit.title },
      h('span', { class: 'hit-title', text: H.displayTitle(hit.title, '对话') }), h('span', { class: 'hit-snippet', text: snippet }));
    const go = () => H.actions.open(hit.conversationId, { turnId: hit.turnId });
    el.addEventListener('click', go);
    el.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); go(); } });
    return el;
  }

  function rename(el, c) {
    const title = el.querySelector('.conv-title');
    if (!title) return;
    renaming = true;
    const input = h('input', { class: 'rename-input', value: c.title || '', 'aria-label': '对话标题', maxlength: '120' });
    title.replaceWith(input);
    input.focus(); input.select();
    let finished = false;
    const finish = async save => {
      if (finished) return;
      finished = true;
      renaming = false;
      const v = input.value.trim();
      if (save && v && v !== c.title) await H.actions.patch(c.id, { title: v });
      render();
      list.querySelector(`.conv[data-id="${CSS.escape(c.id)}"]`)?.focus({ preventScroll: true });
    };
    input.addEventListener('keydown', e => {
      e.stopPropagation();
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
    input.addEventListener('blur', () => finish(true));
    input.addEventListener('click', e => e.stopPropagation());
  }

  async function remove(c) {
    const ok = await H.confirm({ title: '删除对话', body: `删除“${c.title || '新对话'}”？对话记录会被永久删除，项目文件不受影响。`, ok: '删除', danger: true });
    if (ok) await H.actions.remove(c.id);
  }

  function installOutline({chat,scroller,turnEls,jumpTurn}){
    const clamp=H.clamp, tr=(zh,en)=>document.documentElement.lang==='en'?en:zh;
    const nav=h('nav',{class:'turn-index',hidden:true});
    const rail=h('div',{class:'turn-ticks'});
    const question=h('strong'), answer=h('span'), position=h('small');
    const visit=h('button',{type:'button',class:'turn-visit'},position,question,answer);
    const save=h('button',{type:'button',class:'turn-save'});
    const card=h('div',{class:'turn-peek',hidden:true},visit,save);
    nav.append(rail,card);
    scroller.after(nav);
    let owner, rows=[], ticks=[], saved=new Set(), current=-1, peek=-1, hideTimer, frame;
    const key=()=> 'vernier.turnMarks.v1.'+owner;
    function close(){clearTimeout(hideTimer);card.hidden=true;peek=-1;}
    function labelMark(){
      const on=saved.has(rows[peek]?.id);
      save.setAttribute('aria-pressed',String(on));
      save.title=on?tr('取消收藏','Remove bookmark'):tr('收藏本轮','Bookmark turn');
      save.setAttribute('aria-label',save.title);
    }
    function preview(i){
      const t=rows[i];
      if(!t||t.conversationId!==S.currentId)return;
      clearTimeout(hideTimer);
      peek=i;
      const text=t.blocks?.findLast(b=>b.kind==='text'&&b.text?.trim())?.text;
      position.textContent=(i+1)+' / '+rows.length;
      question.textContent=t.userText?.slice(0,220)||tr('附件','Attachments');
      answer.textContent=text?.slice(0,450).replace(/\[([^\]]+)\]\([^)]+\)/g,'$1').replace(/[\x60*#]/g,'').trim()||
        (t.status==='running'?tr('正在处理…','In progress…'):tr('查看本轮记录','View turn'));
      labelMark();
      card.hidden=false;
      const y=ticks[i].getBoundingClientRect().top-nav.getBoundingClientRect().top;
      card.style.top=Math.max(0,Math.min(y-card.offsetHeight/2+9,nav.clientHeight-card.offsetHeight))+'px';
    }
    function go(i){
      const t=rows[i];
      if(t&&jumpTurn(t.id)){
        close();
        const el=turnEls.get(t.id);
        el.tabIndex=-1;
        el.focus({preventScroll:true});
        mark(i);
      }
    }
    visit.onclick=()=>go(peek);
    save.onclick=()=>{
      if(owner!==S.currentId||!rows[peek])return;
      const id=rows[peek].id;
      const next=new Set(saved);
      if(next.has(id))next.delete(id);else next.add(id);
      try{
        if(next.size)localStorage.setItem(key(),JSON.stringify([...next]));else localStorage.removeItem(key());
      }catch{H.toast(tr('无法保存收藏','Bookmark could not be saved'),'warning');return;}
      saved=next;
      ticks[peek].classList.toggle('marked',saved.has(id));
      labelMark();
    };
    nav.onpointerenter=()=>clearTimeout(hideTimer);
    nav.onpointerleave=()=>{hideTimer=setTimeout(close,190);};
    nav.onfocusout=event=>{if(!nav.contains(event.relatedTarget))close();};
    nav.onkeydown=ev=>{
      if(ev.key==='Escape'){
        ev.stopPropagation();ev.preventDefault();
        ticks[peek]?.focus({preventScroll:true});close();return;
      }
      if(ev.target.parentElement!==rail)return;
      if(ev.key==='Tab'&&!ev.shiftKey&&peek>=0){
        ev.preventDefault();save.focus();return;
      }
      const i=ticks.indexOf(ev.target);
      const next={ArrowUp:i-1,ArrowDown:i+1,Home:0,End:rows.length-1}[ev.key];
      if(!Number.isInteger(next))return;
      ev.preventDefault();ticks[clamp(next,0,rows.length-1)]?.focus();
    };
    function mark(i){
      if(i<0||i===current||!ticks[i])return;
      if(ticks[current]){ticks[current].removeAttribute('aria-current');ticks[current].tabIndex=-1;}
      current=i;
      const tick=ticks[i];
      tick.tabIndex=0;
      tick.setAttribute('aria-current','step');
      if(nav.matches(':hover')||nav.contains(document.activeElement))return;
      if(tick.offsetTop<rail.scrollTop||tick.offsetTop+tick.offsetHeight>rail.scrollTop+rail.clientHeight)
        rail.scrollTop=tick.offsetTop-rail.clientHeight/2;
    }
    function follow(){
      frame=0;
      if(nav.hidden||!scroller.clientHeight)return;
      const top=scroller.getBoundingClientRect().top+Math.min(100,scroller.clientHeight*.22);
      let lo=0,hi=rows.length-1;
      if(scroller.scrollTop>0&&scroller.scrollHeight-scroller.clientHeight-scroller.scrollTop<=1)lo=hi;
      // Older turns are in memory even when only the newest page is mounted.
      while(lo<hi){
        const m=Math.ceil((lo+hi)/2), el=turnEls.get(rows[m].id);
        if(!el||el.getBoundingClientRect().top<=top)lo=m;else hi=m-1;
      }
      mark(lo);
    }
    function schedule(){if(!frame)frame=requestAnimationFrame(follow);}
    function resize(){
      nav.style.top=scroller.offsetTop+8+'px';
      nav.style.height=Math.max(0,scroller.clientHeight-16)+'px';
      nav.style.setProperty('--peek-width',Math.max(0,Math.min(355,scroller.clientWidth-46))+'px');
      if(peek>=0)preview(peek);
      schedule();
    }
    function sync(){
      const next=S.turns.filter(t=>t.conversationId===S.currentId&&!t.hidden&&!t.withdrawnAt);
      if(owner===S.currentId&&next.length===rows.length&&next.every((t,i)=>rows[i].id===t.id&&rows[i].userText===t.userText)){
        rows=next;if(peek>=0)preview(peek);schedule();return;
      }
      close();owner=S.currentId;rows=next;current=-1;
      nav.hidden=rows.length===0;
      nav.setAttribute('aria-label',tr('会话索引','Conversation outline'));
      saved=new Set();
      try{const ids=JSON.parse(localStorage.getItem(key()));if(Array.isArray(ids))saved=new Set(ids);}catch{}
      ticks=rows.map((t,i)=>{
        const button=h('button',{type:'button',class:'turn-tick',tabindex:'-1',dataset:{turnKey:t.id},
          'aria-label':(i+1)+' · '+(t.userText?.slice(0,100)||tr('附件','Attachments'))});
        button.classList.toggle('marked',saved.has(t.id));
        button.onpointerenter=button.onfocus=()=>preview(i);
        button.onclick=()=>go(i);
        return button;
      });
      const previous=rail.offsetHeight;
      rail.replaceChildren(...ticks);
      if(previous && previous!==rail.offsetHeight && rail.animate && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches){
        rail.animate([{clipPath:'inset('+Math.max(0,(rail.offsetHeight-previous)/2)+'px 0)'},{clipPath:'inset(0)'}],
          {duration:360,easing:'ease-out'});
      }
      resize();
    }
    scroller.addEventListener('scroll',schedule,{passive:true});
    rail.addEventListener('scroll',()=>{
      if(peek<0)return;
      const tick=ticks[peek];
      if(tick.offsetTop+tick.offsetHeight<=rail.scrollTop||tick.offsetTop>=rail.scrollTop+rail.clientHeight)close();
      else preview(peek);
    },{passive:true});
    new ResizeObserver(resize).observe(scroller);
    new ResizeObserver(schedule).observe(chat);
    window.addEventListener('vernier-language',()=>{owner=undefined;sync();});
    return {sync};
  }

  H.sidebar = { installOutline, init, render, schedule, focusSearch: () => search.focus(), item, groupEl };
})();
