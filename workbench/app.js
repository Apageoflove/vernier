/* Application startup, host event dispatch and conversation commands. */
(() => {
  'use strict';
  const H = window.H, S = H.state, clamp = H.clamp;
  const $ = id => document.getElementById(id);
  const conversationStatusEnabled = () => S.settings?.features?.conversationStatus === true;
  let chat, scroller, app;
  const stream = H.stream, turnEls = stream.nodes;
  // Keep an accepted action locked until the host advances or dismisses its draft.
  const planRequests = new Map();
  const answerRequests = new Map();
  const directAnswersEnabled = () => S.settings?.features?.clarifyButtons === true;

  H.current = () => (S.currentId ? S.convs.get(S.currentId) || null : null);
  H.project = () => H.current()?.project || S.draft.project || '';
  H.running = () => {
    const c = H.current();
    if (!c) return false;
    return S.turns.some(t => t.status === 'running') || c.lastStatus === 'running' || c.lastStatus === 'awaiting-approval' || c.lastStatus === 'awaiting-answer';
  };

  /* ---------- appearance ---------- */
  const darkQuery = matchMedia('(prefers-color-scheme: dark)');
  H.applyAppearance = () => {
    const st = S.settings || {};
    // A new loopback port has no localStorage. Preserve the preloaded palette until bootstrap.
    if (!S.settings && window.harnessDesktop?.isDesktop) return;
    const pref = st.theme || localStorage.getItem('zh.v2.theme') || 'system';
    const dark = pref === 'dark' || (pref === 'system' && darkQuery.matches);
    if (S.settings) H.locale?.use(st.language||'zh-CN');
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    const link = $('hljs-theme');
    const href = '/vendor/hljs-' + (dark ? 'dark' : 'light') + '.css';
    if (link && link.getAttribute('href') !== href) link.setAttribute('href', href);
    const size = clamp(Number(st.fontSize || localStorage.getItem('zh.v2.font') || 14), 11, 20);
    document.documentElement.style.setProperty('--ui-font-size', size + 'px');
    localStorage.setItem('zh.v2.theme', pref);
    localStorage.setItem('zh.v2.font', String(size));
  };
  darkQuery.addEventListener('change', () => H.applyAppearance());

  /* ---------- layout ---------- */
  const narrowLeft = matchMedia('(max-width: 960px)');
  H.layout = {
    init() {
      app = $('app');
      const lw = Number(localStorage.getItem('zh.v2.leftW')) || 232;
      const rw = Number(localStorage.getItem('zh.v2.rightW')) || 328;
      app.style.setProperty('--left-w', clamp(lw, 210, 252) + 'px');
      app.style.setProperty('--right-w', clamp(rw, 300, 380) + 'px');
      const applyLeftWidth = () => {
        app.classList.toggle('narrow-left', narrowLeft.matches);
        this.toggleLeft(!narrowLeft.matches && localStorage.getItem('zh.v2.left') !== '0', false);
      };
      applyLeftWidth();
      narrowLeft.addEventListener('change', applyLeftWidth);
      this.toggleRight(localStorage.getItem('zh.v2.right') === '1', false);
      $('btn-collapse-left').addEventListener('click', () => this.toggleLeft(false));
      $('btn-open-left').addEventListener('click', () => this.toggleLeft(true));
      $('btn-toggle-right').addEventListener('click', () => this.toggleRight());
      $('panel').addEventListener('keydown', e => {
        if (e.key !== 'Escape' || !narrowLeft.matches || e.defaultPrevented || e.isComposing || document.querySelector(':popover-open,dialog[open]')) return;
        e.preventDefault();
        this.toggleRight(false);
      });
      resizer($('resize-left'), 'left');
      resizer($('resize-right'), 'right');
    },
    leftOpen: () => !app.classList.contains('left-closed'),
    rightOpen: () => app.classList.contains('right-open'),
    toggleLeft(open = !this.leftOpen(), save = true) {
      const inside = $('sidebar').contains(document.activeElement);
      const opener = $('btn-open-left');
      const focusOpener = !open && (inside || (save && narrowLeft.matches));
      const focusSidebar = open && (document.activeElement === opener || (save && narrowLeft.matches));
      if (open && narrowLeft.matches) H.composer.dismissPopups();
      // Move the bridge-owned control intact, including its receipt, click handler and hidden state.
      const badge = $('build-fingerprint'), anchor = open ? $('conn') : opener;
      if (badge && badge.previousElementSibling !== anchor) {
        const parent = anchor.parentElement;
        if (parent.moveBefore) parent.moveBefore(badge, anchor.nextSibling);
        else anchor.after(badge);
      }
      app.classList.toggle('left-closed', !open);
      opener.hidden = open;
      for (const button of [opener, $('btn-collapse-left')]) button.setAttribute('aria-expanded', String(open));
      if (save && !narrowLeft.matches) localStorage.setItem('zh.v2.left', open ? '1' : '0');
      if (focusOpener) opener.focus();
      if (focusSidebar) $('search').focus();
    },
    closeNarrowLeft() {
      if (!narrowLeft.matches || !this.leftOpen()) return false;
      this.toggleLeft(false);
      return true;
    },
    toggleRight(open = !this.rightOpen(), save = true) {
      if(!open)H.botDock?.hide(false);
      const returnFocus = !open && $('panel').contains(document.activeElement);
      const toggle = $('btn-toggle-right');
      app.classList.toggle('right-open', open);
      toggle.setAttribute('aria-pressed', String(open));
      toggle.setAttribute('aria-expanded', String(open));
      toggle.setAttribute('aria-controls', 'panel');
      $('panel').inert = !open;
      if (open && save && narrowLeft.matches) $('panel').querySelector('[aria-selected=true]')?.focus();
      if (returnFocus) toggle.focus();
      if (save) localStorage.setItem('zh.v2.right', open ? '1' : '0');
      if (open) H.panels?.refresh(true); else H.panels?.closePreview();
    },
  };
  function resizer(handle, side) {
    const prop = side === 'left' ? '--left-w' : '--right-w';
    const limits = () => side === 'left' ? [210, 252] : [300, 380];
    const set = w => { const [lo, hi] = limits(); app.style.setProperty(prop, Math.round(clamp(w, lo, hi)) + 'px'); };
    const current = () => parseInt(getComputedStyle(app).getPropertyValue(prop), 10) || 300;
    const save = () => localStorage.setItem(side === 'left' ? 'zh.v2.leftW' : 'zh.v2.rightW', String(current()));
    handle.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      e.preventDefault();
      handle.setPointerCapture(e.pointerId);
      handle.classList.add('dragging');
      document.body.classList.add('resizing');
      const move = ev => set(side === 'left' ? ev.clientX : innerWidth - ev.clientX);
      const up = () => {
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', up);
        handle.removeEventListener('pointercancel', up);
        handle.classList.remove('dragging');
        document.body.classList.remove('resizing');
        save();
      };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', up);
      handle.addEventListener('pointercancel', up);
    });
    handle.addEventListener('keydown', e => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      const dir = e.key === 'ArrowRight' ? 1 : -1;
      set(current() + (side === 'left' ? dir : -dir) * 16);
      save();
    });
    handle.addEventListener('dblclick', () => { set(side === 'left' ? 232 : 328); save(); });
    handle.title = '拖动调整宽度，双击恢复默认';
  }

  /* ---------- chat view ---------- */
  let ledgerTimer, ledgerRevision = 0;
  // Items the user cancelled stay listed but are not part of the remaining work.
  const ledgerCount = items => { const kept = items.filter(i => i.status !== 'dropped-by-user'); return `${kept.filter(i => i.status === 'done').length}/${kept.length}`; };
  function refreshLedgerChip() {
    const chip = $('requirements-chip');
    const id = S.currentId;
    const revision = ++ledgerRevision;
    clearTimeout(ledgerTimer);
    // Assistant chats skip requirement capture, so an empty ledger chip would only add noise.
    chip.hidden = !id || !!H.assistant?.isAssistant(H.current());
    if (chip.hidden) return;
    ledgerTimer = setTimeout(async () => {
      try {
        const { items } = await H.api.ledger(id);
        if (revision === ledgerRevision) {
          const count = ledgerCount(items);
          $('requirements-count').textContent = count;
          chip.title = '需求清单：' + count;
        }
      } catch { if (revision === ledgerRevision) chip.hidden = true; }
    }, 80);
  }
  let headerProject, branchLabel = '', branchRequest = 0;
  function updateHeader(forceBranch = false) {
    const c = H.current();
    const display = H.displayTitle(c?.title);
    $('conv-title').textContent = display;
    $('conv-title').title = display;
    const project = H.project();
    if (headerProject !== project || forceBranch === true) {
      headerProject = project;
      branchLabel = '';
      const request = ++branchRequest;
      if (project) H.api.explorer('branch', { project }).then(({branch}) => branch ? `分支 ${branch}` : '无 Git 分支', () => '分支未确认').then(label => {
        if (request === branchRequest) { branchLabel = label; updateHeader(); }
      });
    }
    const destination = project ? ['下次编辑', branchLabel, project].filter(Boolean).join(' · ') : '';
    $('conv-project').textContent = destination;
    $('conv-project').title = destination;
    document.title = (c ? display + ' · ' : '') + (document.documentElement.hasAttribute('data-presentation') ? 'VERNIER' : 'Trutina');
  }

  window.addEventListener('focus', () => updateHeader(true));

  // The status chip projects the current card. It cannot dispatch or change a model.
  function syncGoals(turn) {
    const block = turn?.conversationId === S.currentId && !turn.undone &&
      turn.blocks.findLast(b => b.kind === 'notice' && /^notice:(?:live-(?:status|goals)|steer:|followUp:)/.test(b.id));
    let bar = $('live-goal-strip');
    if (!block || (turn.status !== 'running' && turn.status !== 'incomplete')) {
      if (bar) bar.hidden = true;
      return;
    }
    if (!bar) {
      const slot = $('chat-status');
      if (!slot) return;
      bar = document.createElement('button');
      bar.id = 'live-goal-strip';
      bar.className = 'chip';
      bar.type = 'button';
      bar.setAttribute('aria-live', 'polite');
      bar.style.cssText = 'min-width:0;max-width:44%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
      slot.append(bar);
    }
    bar.hidden = false;
    const label = /^notice:(steer|followUp):/.test(block.id) ? '待接入 · ' + block.text : block.text;
    bar.textContent = label.split('\n')[0];
    bar.title = label;
    bar.onclick = () => showLedger(turn.conversationId);
  }
  function syncAgentRoute() {
    const turn = S.turns.at(-1);
    syncGoals(turn);
    const history=turn?.blocks.filter(b=>b.kind==='notice'&&
      (b.id.startsWith('notice:route:')||b.id==='delegation:scout'))??[];
    const latestRoute=history.findLast(b=>b.id.startsWith('notice:route:'));
    const card = turn?.conversationId === S.currentId && !turn.undone &&
      turn.blocks.findLast(b => b.kind === 'subagent' && (b.delegation || b.abilities?.length));
    let chip = $('auto-agent-route');
    if (!card && (!latestRoute || turn.undone || turn.conversationId!==S.currentId)) { if (chip) chip.hidden = true; return; }
    if (!chip) {
      const status = $('chat-status');
      if (!status) return;
      chip = document.createElement('button');
      chip.id = 'auto-agent-route';
      chip.type = 'button';
      chip.className = 'chip';
      chip.style.cssText = 'min-width:0;max-width:48%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
      status.append(chip);
    }
    const trace=history.map(b=>b.text).join('\n');
    if(latestRoute){
      chip.hidden=false;
      chip.textContent=latestRoute.text;
      chip.title=trace;
      chip.onclick=()=>H.focusTurnBlock(turn.id,latestRoute.id);
      return;
    }
    const roles = card.abilities?.map(a => a.name).join(' + ') || '待取证';
    const facts = [roles, card.modelId?.split('/').at(-1), card.thinking, card.hostReceipt ? '已核验' : card.status === 'completed' ? '候选待核' : H.AGENT_STATUS[card.status]].filter(Boolean).join(' · ');
    chip.hidden = false;
    chip.textContent = facts;
    chip.title = [facts, trace, card.modelId, card.delegation?.reason].filter(Boolean).join('\n');
    chip.onclick = () => H.focusTurnBlock(turn.id, card.id);
  }

  function stopLabel(turn) {
    if (!turn) return '';
    if (turn.operatorPause === 'paused' || (turn.status === 'aborted' && turn.blocks.some(b=>b.id.startsWith('hook:loop:')))) return '已暂停';
    return ({error:'出错',aborted:'已取消',incomplete:'已中断',done:'已结束'})[turn.status] || '';
  }
  H.stopLabel = stopLabel;
  function syncTodoDock() {
    syncAgentRoute();
    const latest = S.turns.findLast(t => t.blocks.some(b => b.kind === 'todo'));
    H.updateTodoDock(latest?.blocks.findLast(b => b.kind === 'todo')?.items ?? [], stopLabel(latest));
    const current = S.turns.at(-1);
    const reason = current?.blocks.findLast(b=>b.kind==='tool'&&b.status==='denied');
    const slot = $('chat-status');
    if (slot) {
      let note = $('last-denial');
      if (!note && reason) { note = document.createElement('span'); note.id='last-denial'; note.setAttribute('role','status'); slot.append(note); }
      if (note) {
        note.hidden = !reason || current.status==='done';
        note.textContent = note.title = reason ? [stopLabel(current),reason.name,reason.result||'被策略拦截'].filter(Boolean).join(' · ') : '';
      }
    }
  }

  let outline;
  // Navigation never changes the active branch, reloads the session or submits a draft.
  function jumpTurn(id) {
    const index=S.turns.findIndex(t=>t.id===id&&t.conversationId===S.currentId&&!t.hidden);
    if(index<0)return false;
    S.pinned=false;
    if(!turnEls.has(id)){
      S.limit=Math.max(S.limit,S.turns.length-index);
      stream.render();
    }
    const node=turnEls.get(id);
    if(!node?.isConnected)return false;
    node.scrollIntoView({block:'start',inline:'nearest'});
    return true;
  }

  function renderChat() {
    settleScopedRequests();
    syncTodoDock();
    refreshLedgerChip();
    updateHeader();
    stream.render();
    outline?.sync();
    window.dispatchEvent(new Event("vernier-transcript"));
  }
  H.view = { render: renderChat, jumpTurn };

  /** Reveal and focus the requested block in an already rendered turn. */
  H.focusTurnBlock = (turnId, blockId) => {
    const turn = turnEls.get(turnId);
    if (!turn?.isConnected || typeof blockId !== 'string' || !blockId) return false;
    if(turn.classList.contains('answer-only'))turn.querySelector('.turn-steps')?.click();
    const block = turn.querySelector(`[data-block-id="${CSS.escape(blockId)}"]`);
    if (!block) return false;
    for (let parent = block.parentElement; parent !== turn; parent = parent.parentElement) {
      if (parent.tagName === 'DETAILS') parent.open = true;
    }
    if (!block.hasAttribute('tabindex')) block.tabIndex = -1;
    block.focus({ preventScroll: true });
    block.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    return true;
  };

  function afterChange() {
    syncTodoDock();
    H.composer.sync();
    H.panels.refresh();
  }

  /** Resolve a draft against the current Coding conversation and its latest visible turn. */
  function currentPlan(turn) {
    const conv = H.current();
    const latest = S.turns.at(-1);
    if (!conv || conv.id !== turn.conversationId || H.assistant?.isAssistant(conv) || H.assistant?.lockedReason(conv)) return null;
    if (latest?.id !== turn.id || latest.undone || latest.planReview?.kind !== 'draft' || latest.planReview.dismissed ||
        latest.planReview.project !== conv.project) return null;
    return latest;
  }

  /** Derive the available controls from the same checks used when they are activated. */
  H.planReviewState = turn => {
    const draft = currentPlan(turn);
    if (!draft) return '';
    if (planRequests.get(draft.conversationId) === draft.id) return 'pending';
    if (H.running()) return '';
    return draft.status === 'done' && draft.blocks.some(b => b.kind === 'text' && b.text?.trim()) ? 'approve' : 'dismiss';
  };

  /** Apply plan availability without replacing the turn's streamed text or other controls. */
  function refreshPlanReview(turn = S.turns.at(-1)) {
    if (turn?.planReview?.kind === 'draft') H.patchPlanReview(turnEls.get(turn.id), turn);
  }

  /** Retire submitted actions when their turn can no longer accept them. */
  function settleScopedRequests() {
    const requested = planRequests.get(S.currentId);
    const latest = S.turns.at(-1);
    if (requested && (latest?.id !== requested || latest.planReview?.dismissed)) planRequests.delete(S.currentId);
    const answers = answerRequests.get(S.currentId);
    if (answers && (answers.turnId !== latest?.id || latest.status !== 'running')) answerRequests.delete(S.currentId);
  }

  function putTurn(turn) {
    refreshLedgerChip();
    if (!Array.isArray(turn.blocks)) turn.blocks = [];
    const previousLatest = S.turns.at(-1);
    const i = S.turns.findIndex(t => t.id === turn.id);
    const previous = S.turns[i];
    if (i >= 0 && !turn.versions) turn.versions = S.turns[i].versions;
    if (i >= 0) S.turns[i] = turn; else S.turns.push(turn);
    settleScopedRequests();
    stream.replace(turn, previous);
    outline?.sync();
    if (previousLatest?.id !== S.turns.at(-1)?.id) refreshPlanReview(previousLatest);
    afterChange();
  }

  function findTurn(ev) {
    if (ev.conversationId !== S.currentId) return null;
    const turn = S.turns.find(t => t.id === ev.turnId);
    if (!turn) scheduleRefetch();
    return turn || null;
  }

  function onBlock(ev) {
    const turn = findTurn(ev);
    if (!turn || !ev.block) return;
    if (ev.block.name === 'ledger_update' || /^notice:(steer|followUp):/.test(ev.block.id)) refreshLedgerChip();
    const i = turn.blocks.findIndex(b => b.id === ev.block.id);
    if (i >= 0) turn.blocks[i] = ev.block; else turn.blocks.push(ev.block);
    if (/^notice:live-/.test(ev.block.id)) refreshLedgerChip();
    if (ev.block.kind === 'notice' || ev.block.kind === 'subagent') syncAgentRoute();
    stream.block(turn, ev.block);
    if (ev.block.status==='denied') syncTodoDock();
    if (ev.block.kind === 'text' && turn.status === 'done') refreshPlanReview(turn);
    if (!conversationStatusEnabled() && turn.status === 'running' && Date.parse(turn.startedAt) >= noticeStart
      && ev.block.kind === 'approval' && ev.block.decision === 'pending') {
      const pending = turn.blocks.filter(block => block.kind === 'approval' && block.decision === 'pending').length;
      turnNotice(turn.id, 'approval:' + ev.block.approvalId, `待审批 · ${pending} 项`, 'warning', `[data-block-id="${CSS.escape(ev.block.id)}"]`);
    }
    afterChange();
  }

  function onDelta(ev) {
    const turn = findTurn(ev);
    if (turn) stream.delta(turn, ev);
  }

  function onUsage(ev) {
    const turn = findTurn(ev);
    if (!turn) return;
    turn.usage = ev.usage;
    if (turn.status !== 'running') H.patchFooter(turnEls.get(turn.id), turn);
    H.composer.sync();
  }

  // One ordering rule for stream events, reconnects, detail fetches and PATCH replies.
  function snapshot(c, before, fields) {
    const current = S.convs.get(c.id);
    if (!current) return c;
    if (current.revision != null && (c.revision ?? -1) < current.revision) return current;
    if (c.revision == null && before && current !== before) {
      // Older hosts cannot order snapshots. Merge only fields owned by this request.
      if (!fields) return current;
      const next = {...current};
      for (const key of Object.keys(fields)) if (key in c && before[key] === current[key]) next[key] = c[key];
      return next;
    }
    return c;
  }
  function onConversation(c) {
    if (!c || !c.id) return;
    S.convs.set(c.id, snapshot(c));
    if (c.id === S.currentId) {
      updateHeader();
      H.composer.sync();
      refreshPlanReview();
      if (c.unread && document.visibilityState === 'visible') void markRead(c.id);
    }
    H.sidebar.schedule();
  }

  async function markRead(id) {
    const before = S.convs.get(id);
    try { const c = await H.api.update(id, { unread: false }); if (S.convs.has(id)) S.convs.set(id, snapshot(c,before,{unread:false})); H.sidebar.schedule(); } catch { /* not critical */ }
  }

  let refetchTimer = 0;
  function scheduleRefetch() {
    clearTimeout(refetchTimer);
    refetchTimer = setTimeout(refetchCurrent, 300);
  }
  async function refetchCurrent() {
    const request = openRequest;
    const id = S.currentId;
    if (!id) return;
    try {
      const before = S.convs.get(id);
      const data = await H.api.conversation(id);
      if (request !== openRequest || S.currentId !== id || !S.convs.has(id)) return;
      S.convs.set(id, snapshot(data.conversation,before));
      S.turns = data.turns || [];
      S.branchOptions = { id, versions: data.versions ?? [] };
      stream.reset();
      const pinned = S.pinned, top = scroller.scrollTop;
      renderChat();
      if (pinned) scroller.scrollTop = scroller.scrollHeight; else scroller.scrollTop = top;
      afterChange();
      H.sidebar.schedule();
    } catch (e) {
      if (e.status === 404 && request === openRequest && S.currentId === id) newChat();
    }
  }

  const statusNotices = new Set();
  const noticeStart = Date.now();
  /** Apply delivery flags without re-rendering the chat or reloading its draft. */
  H.refreshDeliverySettings = () => {
    if (S.settings?.features?.turnReview !== true) H.panels.clearTurnReview();
    for (const t of S.turns) H.patchDeliverySettings(turnEls.get(t.id), t);
    H.settings.syncDeliveryToggles();
  };

  /** Refresh open question controls when the choice behavior changes in settings. */
  function refreshClarifyChoices() {
    for (const turn of S.turns) {
      const el = turnEls.get(turn.id);
      if (!el) continue;
      for (const block of turn.blocks) {
        if (block.kind === 'question' && block.answer === undefined && block.choices?.length) H.patchBlock(el, turn, block);
      }
    }
  }

  function turnNotice(id, key, message, level, selector, expand = false) {
    if (document.visibilityState !== 'visible' || statusNotices.has(key)) return;
    statusNotices.add(key);
    if (statusNotices.size > 500) statusNotices.delete(statusNotices.values().next().value);
    H.toast(message, level, { ms: 6500, action: { label: '查看', run() {
      const target = turnEls.get(id)?.querySelector(selector);
      if (!target) return;
      const article=turnEls.get(id);
      if(article?.classList.contains('answer-only'))article.querySelector('.turn-steps')?.click();
      if (expand) target.open = true;
      target.scrollIntoView({ block: 'nearest' });
      (target.querySelector('button, summary') ?? target).focus({ preventScroll: true });
    } } });
  }
  function handle(ev) {
    if (!ev || typeof ev !== 'object') return;
    if (typeof ev.seq === 'number') {
      if (ev.seq <= S.lastSeq) return;
      if (firstAfterConnect && S.lastSeq > 0 && ev.seq > S.lastSeq + 1) resync();
      S.lastSeq = ev.seq;
    }
    firstAfterConnect = false;
    window.dispatchEvent(new CustomEvent('harness:event', { detail: ev }));
    switch (ev.type) {
      case 'conversation': onConversation(ev.conversation); break;
      case 'conversation_deleted':
        S.convs.delete(ev.conversationId);
        try{localStorage.removeItem('vernier.turnMarks.v1.'+ev.conversationId);}catch{}
        planRequests.delete(ev.conversationId);
        answerRequests.delete(ev.conversationId);
        if (ev.conversationId === S.currentId) newChat();
        H.sidebar.schedule();
        break;
      case 'turn':
        if (ev.turn?.conversationId === S.currentId) {
          const previous = S.turns.find(turn => turn.id === ev.turn.id);
          putTurn(ev.turn);
          if (ev.turn.status!=='running'||ev.turn.operatorPause) H.sidebar.schedule();
          const v = ev.turn.verification;
          if (!conversationStatusEnabled() && previous?.status === 'running' && Date.parse(ev.turn.endedAt) >= noticeStart && v?.checks?.length) {
            const label = { passed: '验证通过', failed: '验证失败', unverified: '未验证' }[v.state] ?? '命令检查';
            turnNotice(ev.turn.id, 'verify:' + ev.turn.id, `${label} · ${v.checks.filter(check => check.exitCode === 0).length}/${v.checks.length}`,
              v.state === 'passed' ? 'success' : 'warning', '.verification-evidence', true);
          }
        }
        break;
      case 'block': onBlock(ev); break;
      case 'delta': onDelta(ev); break;
      case 'usage': onUsage(ev); break;
      case 'models': S.models = ev.models || []; H.composer.sync(); H.settings.onEvent(ev); break;
      case 'settings': {
        const wasDirect = directAnswersEnabled();
        S.settings = ev.settings;
        H.applyAppearance();
        H.composer.sync();
        H.refreshDeliverySettings();
        if (wasDirect !== directAnswersEnabled()) refreshClarifyChoices();
        H.settings.onEvent(ev);
        break;
      }
      case 'cron': case 'bot': H.settings.onEvent(ev); break;
      case 'notification': {
        if (conversationStatusEnabled() && ev.source === 'chat-turn') break;
        const id = ev.conversationId;
        const action = id && id !== S.currentId && S.convs.has(id) ? { label: '查看', run: () => open(id) } : undefined;
        H.toast(ev.title + (ev.body ? '：' + ev.body : ''), ev.level || 'info', { action });
        break;
      }
      default: break;
    }
  }

  let firstAfterConnect = false, everConnected = false;
  async function resync() {
    try {
      const before = new Map(S.convs);
      const b = await H.api.bootstrap();
      const fresh = new Map();
      for (const c of b.conversations || []) {
        if (!before.has(c.id) || S.convs.has(c.id)) fresh.set(c.id,snapshot(c,before.get(c.id)));
      }
      for (const [id,c] of S.convs) if (!fresh.has(id) && before.get(id)!==c) fresh.set(id,c);
      S.convs = fresh;
      S.models = b.models || S.models;
      S.relayOrder = Object.freeze([...(b.relayOrder ?? [])]);
      if (b.settings) {
        const wasDirect = directAnswersEnabled();
        S.settings = b.settings;
        H.refreshDeliverySettings();
        if (wasDirect !== directAnswersEnabled()) refreshClarifyChoices();
      }
      H.sidebar.schedule();
    } catch { /* stream retry covers it */ }
    scheduleRefetch();
  }
  function setConn(state) {
    const el = $('conn');
    el.className = 'conn ' + state;
    $('conn-text').textContent = state === 'open' ? '已连接' : state === 'retry' ? '正在重连…' : '连接中';
    S.connected = state === 'open';
  }
  function startEvents() {
    H.openEvents({
      since: () => S.lastSeq,
      onEvent: handle,
      onState: state => {
        setConn(state);
        if (state === 'open') {
          H.automation?.refreshIfActive();
          firstAfterConnect = true;
          if (everConnected) resync();
          everConnected = true;
        }
      },
    });
  }

  /* ---------- actions ---------- */
  function rememberProject(p) {
    if (!p) return;
    S.recentProjects = [p, ...S.recentProjects.filter(x => x !== p)].slice(0, 8);
  }

  function newChat(project) {
    ++openRequest;
    stream.closeEditor();
    H.automation?.showChat();
    H.layout.closeNarrowLeft();
    const current = H.assistant?.isAssistant(H.current()) ? null : H.current();
    S.draft.project = H.projectsLogic.defaultProject({ explicit: project, current, selected: S.selectedProject });
    if (S.draft.project) S.selectedProject = S.draft.project;
    S.currentId = null;
    S.turns = [];
    localStorage.removeItem('zh.v2.current');
    S.pinned = true;
    renderChat();
    H.sidebar.render();
    showHandoff(null);
    H.composer.loadDraft(null);
    H.composer.sync();
    H.panels.reset();
    H.composer.focus();
  }

  let openRequest = 0;
  function showHandoff(id,text){
    const bar=$('carried-context'),control=$('handoff-inspect');
    if(!bar||!control)return;
    bar.hidden=!text||id!==S.currentId;
    control.onclick=null;
    if(bar.hidden)return;
    control.onclick=()=>{
      if(S.currentId===id)void H.confirm({title:'接续时保存的背景',body:H.h('div',{class:'handoff-preview'},
        H.h('pre',{class:'handoff-text',text})),ok:'关闭',cancelLabel:null});
    };
  }

  async function open(id, { turnId } = {}) {
    if (!S.convs.has(id)) return;
    H.automation?.showChat();
    H.layout.closeNarrowLeft();
    H.assistant?.follow(S.convs.get(id));
    const request = ++openRequest;
    const changed = S.currentId !== id;
    if (changed) stream.closeEditor();
    S.currentId = id;
    if (!H.assistant?.isAssistant(S.convs.get(id))) S.selectedProject = S.convs.get(id).project || S.selectedProject;
    localStorage.setItem('zh.v2.current', id);
    if (changed) {
      S.turns = [];
      outline?.sync();
      stream.status('loading', '正在加载…');
      updateHeader();
      showHandoff(id);
      H.composer.loadDraft(id);
      H.composer.sync();
    }
    H.sidebar.render();
    try {
      const before = S.convs.get(id);
      const data = await H.api.conversation(id);
      if (request !== openRequest || S.currentId !== id || !S.convs.has(id)) return;
      S.convs.set(id, snapshot(data.conversation,before));
      showHandoff(id,data.handoffContext);
      headerProject = undefined;
      S.turns = data.turns || [];
      S.branchOptions = { id, versions: data.versions ?? [] };
      S.limit = Math.max(200, turnId ? S.turns.length - S.turns.findIndex(t => t.id === turnId) : 200);
      stream.reset();
      renderChat();
      S.pinned = true;
      scroller.scrollTop = scroller.scrollHeight;
      if (turnId) {
        const el = turnEls.get(turnId);
        if (el) { S.pinned = false; el.scrollIntoView({ block: 'start' }); el.classList.add('flash'); }
      }
      if (data.conversation.unread) void markRead(id);
      H.panels.reset();
      afterChange();
      H.sidebar.render();
      H.composer.focus();
    } catch (e) {
      if (request !== openRequest || S.currentId !== id) return;
      stream.status('error', '打开对话失败：' + e.message);
    }
  }

  /** New coding chats in a Git repository write in their own worktree unless the user turned this off. */
  async function worktreeConversation(text, assertCurrent) {
    if (localStorage.getItem('zh.worktreeDefault') === '0') return null;
    const repoRoot = S.draft.project;
    const title = (text || '').trim().slice(0, 40) || undefined;
    let plan;
    try { plan = await H.api.previewWorktree({ repoRoot, title }); } catch { return null; }
    assertCurrent();
    if (plan.dirty) { H.toast('主检出有未提交的改动，本次直接在项目中修改。提交后新会话会使用独立工作树。', 'warning'); return null; }
    try { return (await H.api.createWorktree({ repoRoot, title })).conversation; }
    catch (error) { H.toast('本次未使用独立工作树：' + error.message, 'warning'); return null; }
  }

  async function ensureConversation(text, scope, onCreated) {
    let conv = H.current();
    if (conv) return conv;
    // A directory picker, preview or creation may complete after navigation, even back to a new draft.
    const request = openRequest, assistant = H.assistant?.active();
    let project = S.draft.project;
    const assertCurrent = () => {
      if (request !== openRequest || S.currentId || project !== S.draft.project || assistant !== H.assistant?.active()) {
        throw new Error('会话或项目已切换，未发送消息。请回到原草稿核对。');
      }
    };
    if (assistant) {
      conv = await H.assistant.create();
      assertCurrent();
      // The assistant service can reuse an empty conversation. Bind the visible
      // choices before sending and leave the draft intact if the update fails.
      const route = S.draft.autoRoute || 'manual';
      const patch = {};
      if (route !== (conv.autoRoute || 'manual')) patch.autoRoute = route;
      if (S.draft.thinking && S.draft.thinking !== conv.thinking) patch.thinking = S.draft.thinking;
      if (Object.keys(patch).length) {
        conv = await H.api.update(conv.id, patch);
        assertCurrent();
      }
      onCreated?.(conv.id);
      S.convs.set(conv.id, snapshot(conv));
      S.currentId = conv.id;
      localStorage.setItem('zh.v2.current', conv.id);
      S.turns = [];
      S.draft = { project: S.draft.project, modelId: null, permission: null, thinking: null };
      renderChat();
      H.sidebar.render();
      return conv;
    }
    if (!S.draft.project) {
      const p = await H.projects.choose('');
      assertCurrent();
      if (!p) throw new Error('请先选择项目目录');
      project = S.draft.project = p;
    }
    // Read-only messages must not trigger a worktree creation before the host sees the restriction.
    const isolated = scope === 'read' || scope === 'read-main' ? null : await worktreeConversation(text, assertCurrent);
    assertCurrent();
    if (isolated) {
      const patch = {};
      if (S.draft.autoRoute) patch.autoRoute = S.draft.autoRoute;
      if (S.draft.modelId) patch.modelId = S.draft.modelId;
      if (S.draft.permission) patch.permission = S.draft.permission;
      conv = Object.keys(patch).length ? await H.api.update(isolated.id, patch).catch(() => isolated) : isolated;
    } else {
      const body = { project: S.draft.project };
      if (S.draft.autoRoute) body.autoRoute = S.draft.autoRoute;
      if (S.draft.modelId) body.modelId = S.draft.modelId;
      if (S.draft.permission) body.permission = S.draft.permission;
      conv = await H.api.createConversation(body);
    }
    assertCurrent();
    S.convs.set(conv.id, snapshot(conv));
    if (S.draft.thinking && S.draft.thinking !== conv.thinking) {
      try { conv = await H.api.update(conv.id, { thinking: S.draft.thinking }); S.convs.set(conv.id, snapshot(conv)); } catch { /* keep default */ }
      assertCurrent();
    }
    onCreated?.(conv.id);
    S.currentId = conv.id;
    localStorage.setItem('zh.v2.current', conv.id);
    S.turns = [];
    S.draft = { project: S.draft.project, modelId: null, permission: null, thinking: null };
    rememberProject(conv.project);
    S.selectedProject = conv.project;
    void H.projects.reload();
    renderChat();
    H.sidebar.render();
    return conv;
  }

  /** A scoped request is only valid for an idle, manually composed Coding message. */
  H.turnScopeReason = (text, delivery) => {
    const c = H.current();
    if (H.assistant?.active() || H.automation?.isActive() || (S.currentId && !c) ||
        (c && (c.origin !== 'user' || c.mode === 'strict' || c.archived))) return '仅限手动发送的 Coding 消息。';
    if (delivery || H.running()) return '运行中的引导和排队消息不支持本次限制。';
    const latest = S.turns.at(-1);
    if (/^\/plan(?:\s|$)/u.test(text.trim()) || (latest && H.planReviewState(latest))) return '计划操作不支持本次限制。';
    return '';
  };

  /** Carry a staged knowledge selection only through the ordinary composer send. */
  async function send(text, attachments = [], delivery, excludedSkills = [], scope, onCreated) {
    const checkScope = () => {
      if (scope === undefined) return;
      if (!H.composer.scopeInfo(scope)) throw new Error('本次限制无效，请恢复原策略后重新选择。');
      const reason = H.turnScopeReason(text, delivery);
      if (reason) throw new Error(reason);
    };
    checkScope();
    const outgoing = text.trim();
    if (!H.assistant?.active() && /^\/plan(?:\s|$)/u.test(outgoing)) {
      const latest = S.turns.at(-1);
      if (H.running() || (latest && planRequests.get(latest.conversationId) === latest.id)) {
        throw new Error('对话正在运行，请等本轮结束后再准备计划。');
      }
      if (outgoing === '/plan') throw new Error('请输入 /plan 任务，再发送计划请求。');
    }
    const knowledge = H.knowledgeAttachment;
    const ticket = knowledge?.beginSend(delivery);
    let conv, r;
    try {
      const request = openRequest;
      conv = await ensureConversation(text, scope, onCreated);
      if (request !== openRequest || S.currentId !== conv.id) throw new Error('会话已切换，未发送消息。');
      checkScope();
      const body = { text };
      if (scope) body.scope = scope;
      if (attachments.length) body.attachments = attachments;
      if (delivery) body.delivery = delivery;
      if (excludedSkills.length) body.excludedSkills = excludedSkills;
      const libraryIds = knowledge?.libraryIdsForSend(ticket, conv);
      if (libraryIds !== undefined) body.knowledgeLibraryIds = libraryIds;
      r = await H.api.send(conv.id, body);
      if ((ticket || scope) && !r?.turnId) throw new Error('宿主未确认消息已发送，请核对后重试。');
    } catch (error) {
      knowledge?.finishSend(ticket, false);
      throw error;
    }
    knowledge?.finishSend(ticket, true);
    if (S.currentId !== conv.id) return;
    if (r?.turnId && !S.turns.some(t => t.id === r.turnId)) {
      putTurn({ id: r.turnId, conversationId: conv.id, userText: text, attachments, ...(scope && { scope }), modelId: conv.modelId, status: 'running', blocks: [], usage: null, startedAt: new Date().toISOString(), endedAt: null, undone: false });
    }
    S.pinned = true;
    scroller.scrollTop = scroller.scrollHeight;
  }

  /** Submit an explicit decision for the turn the operator reviewed. */
  async function decidePlan(turn, kind) {
    const draft = currentPlan(turn);
    if (!draft) { H.toast('这份计划已过期，请查看当前会话的最新轮。', 'warning'); return; }
    const state = H.planReviewState(draft);
    if (state === 'pending') return;
    if (!state) { H.toast('对话正在运行，请等本轮结束后再处理计划。', 'warning'); return; }
    if (kind === 'approve' && state !== 'approve') { H.toast('这份计划还没有可批准的正文。', 'warning'); return; }
    const { conversationId, id: turnId } = draft;
    const view = openRequest;
    planRequests.set(conversationId, turnId);
    refreshPlanReview(draft);
    try {
      await H.api.send(conversationId, { text: '', planAction: { kind, turnId } });
    } catch (error) {
      if (planRequests.get(conversationId) === turnId) planRequests.delete(conversationId);
      if (S.currentId === conversationId) {
        refreshPlanReview();
        if (view === openRequest) H.toast(error.message, 'error');
      }
    }
  }

  /** Return from an execution to its source plan, including plans above the rendered window. */
  async function showPlan(conversationId, turnId) {
    if (S.currentId !== conversationId) return;
    const draft = S.turns.find(t => t.id === turnId && t.planReview?.kind === 'draft');
    if (!draft) { H.toast('在当前分支中找不到原计划。', 'warning'); return; }
    const blockId = draft.blocks.find(b => b.kind === 'text' && b.text?.trim())?.id ?? 'plan-review';
    if (H.focusTurnBlock(turnId, blockId)) return;
    await open(conversationId, { turnId });
    if (S.currentId === conversationId) H.focusTurnBlock(turnId, blockId);
  }

  /** Resolve the choice only against its original open question on the active turn. */
  function activeQuestion({ conversationId, turnId }, questionId) {
    const conv = H.current();
    const turn = S.turns.at(-1);
    if (conv?.id !== conversationId || H.assistant?.lockedReason(conv) ||
        turn?.id !== turnId || turn.status !== 'running') return null;
    const block = turn.blocks.find(b => b.kind === 'question' && b.questionId === questionId && b.answer === undefined && !b.cancelled);
    return block && (block.learning || directAnswersEnabled()) ? { turn, block } : null;
  }

  /** Keep a question locked across HTTP success and any delay before the host publishes the answer. */
  H.questionAnswerPending = ({ conversationId, turnId }, questionId) => {
    const request = answerRequests.get(conversationId);
    return request?.turnId === turnId && request.questions.has(questionId);
  };

  /** Send a directed answer through the existing endpoint without using the composer. */
  async function answerQuestion(ctx, questionId, text) {
    if (ctx.conversationId !== S.currentId) return;
    const target = activeQuestion(ctx, questionId);
    if (!target?.block.choices?.includes(text)) { H.toast('这道题已结束或内容已更新，请查看当前问题。', 'warning'); return; }
    if (H.questionAnswerPending(ctx, questionId)) return;
    const { conversationId, turnId } = ctx;
    const view = openRequest;
    let request = answerRequests.get(conversationId);
    if (request?.turnId !== turnId) {
      request = { turnId, questions: new Set() };
      answerRequests.set(conversationId, request);
    }
    request.questions.add(questionId);
    H.patchQuestionPending(turnEls.get(turnId), target.block.id, true);
    try {
      await H.api.send(conversationId, { text, questionId });
    } catch (error) {
      request.questions.delete(questionId);
      const current = activeQuestion(ctx, questionId);
      if (current) {
        H.patchQuestionPending(turnEls.get(turnId), current.block.id, false);
        if (view === openRequest) H.toast(error.message, 'error');
      }
    }
  }

  async function abort() {
    const c = H.current();
    if (!c || H.assistant?.lockedReason(c)) return;
    try { await H.api.abort(c.id); } catch (e) { H.toast(e.message, 'error'); }
  }


  /** A conflicted preview can still be inspected before choosing a conversation-only action. */
  function rewindBlocked(view) {
    return Boolean(view.pending || view.conflicts.length || view.omissions.some(item => item.blocking));
  }

  // Match each snapshot to its own recorded turn. Never reconstruct missing
  // file contents from disk or treat an unavailable preview as an empty patch.
  function rewindDetails(view) {
    const turns = new Map(S.turns.map(t => [t.id,t]));
    const key = path => String(path).replaceAll('\\','/');
    return { ...view, files:view.files.map(file => {
      const blocks = turns.get(file.turnId)?.blocks ?? [];
      const edits = blocks.filter(b => b.kind === 'change' && key(b.change.path) === key(file.path));
      return { ...file, edits:edits.map(b => b.change) };
    }) };
  }

  async function undo(turn) {
    const c = H.current();
    if (!c) return;
    try {
      const view = await H.api.rewindPreview(c.id, turn.id);
      if (S.currentId !== c.id) return;
      const blocked = rewindBlocked(view);
      const preview = H.turnViews.rewind(rewindDetails(view));
      let ok;
      try {
        ok = await H.confirm({ title: '撤销本轮改动', body: preview.body, ok: blocked ? '知道了' : '撤销' });
      } finally { await preview.dispose(); }
      if (!ok || blocked || S.currentId !== c.id) return;
      const r = await H.api.undo(c.id, turn.id, view.revision);
      const result = { restored: r.restored || [], conflicts: r.conflicts || [] };
      S.undoResults.set(turn.id, result);
      H.toast(`已还原 ${result.restored.length} 个文件`, 'success');
      await refetchCurrent();
      H.panels.refresh(true);
    } catch (e) { H.toast(e.message, 'error'); }
  }

  function undoLast() {
    const turn = [...S.turns].reverse().find(t => !t.undone && t.status !== 'running' && t.blocks.some(b => b.kind === 'change'));
    if (!turn) { H.toast('没有可以撤销的文件改动'); return; }
    void undo(turn);
  }

  /** Resume an errored or interrupted last turn in place. */
  async function continueTurn(turn, chooseModel = false) {
    const id = turn.conversationId;
    let modelId;
    if (chooseModel) {
      const order = S.relayOrder ?? [];
      // The initial message mirrors turn.attachments. Count later additions without rendering attachment data.
      const attachments = [...(turn.attachments ?? []), ...(turn.messages ?? []).flatMap(m =>
        m.kind === 'initial' && turn.attachments?.length ? [] : m.attachments ?? [])];
      const images = attachments.filter(a => a.kind === 'image').length;
      const pinned = turn.planReview && images > 0;
      if (order.length || pinned) {
        const at = order.indexOf(turn.modelId);
        const successors = at < 0 ? [] : order.slice(at + 1);
        const relay = H.turnViews.relay({
          modelId: turn.modelId, ids: S.models.map(m => m.id), successors,
          total: attachments.length, images, risky: turn.access !== 'read' || Boolean(turn.planReview),
          pinned: Boolean(pinned),
        });
        try {
          await H.confirm({ title: '个人接力顺序', body: relay.body, ok: '关闭', cancelLabel: null });
        } finally { await relay.dispose(); }
        return;
      }
      const fallback = H.turnViews.fallback(S.models.map(m => m.id), turn.modelId, S.settings?.engine?.fallbackModelId);
      try {
        if (!await H.confirm({ title: '选择备用模型', body: fallback.body, ok: '继续本轮' })) return;
        modelId = fallback.view.selected();
        if (S.currentId !== id || !modelId || modelId === turn.modelId || !S.models.some(m => m.id === modelId)) return;
      } finally { await fallback.dispose(); }
    }
    try {
      await H.api.continueTurn(id, turn.id, modelId);
      if (id === S.currentId) S.pinned = true;
    } catch (e) { H.toast(e.message, 'error'); }
  }

  async function compact() {
    const c = H.current();
    if (!c) { H.toast('先打开一个对话'); return; }
    if (H.assistant?.lockedReason(c)) return;
    $('compact-info').showPopover();
    try { await H.api.compact(c.id); H.toast('上下文已压缩', 'success'); } catch (e) { H.toast(e.message, 'error'); }
  }

  async function patch(id, change) {
    try {
      const before = S.convs.get(id);
      const payload = 'permission' in change && before?.revision != null
        ? {...change, expectedRevision:before.revision} : change;
      let response;
      try { response = await H.api.update(id,payload); }
      catch (error) {
        if (error.status === 409 && S.convs.has(id)) onConversation((await H.api.conversation(id)).conversation);
        throw error;
      }
      if (response.id !== id || !S.convs.has(id)) return null;
      const c = snapshot(response,before,change);
      S.convs.set(id,c);
      if (c.id === S.currentId) { updateHeader(); H.composer.sync(); }
      H.sidebar.schedule();
      return c;
    } catch (e) { H.toast(e.message, 'error'); return null; }
  }
  async function importCopy(bundle, project) {
    const ok = await H.confirm({ title: '导入会话文字副本', body: `将“${bundle.title}”的 ${bundle.turns.length} 轮对话导入 ${project}？副本使用询问权限，仅包含可见的用户和助手文字。`, ok: '导入副本' });
    if (!ok) return;
    const c = await H.api.importTranscript(bundle, project);
    S.convs.set(c.id, c);
    rememberProject(c.project);
    H.sidebar.schedule();
    await open(c.id);
  }
  async function patchCurrent(change) {
    const c = H.current();
    if (c && 'project' in change) {
      if (H.projectsLogic.samePath(c.project, change.project)) return;
      try { await importCopy(await H.api.exportTranscript(c.id), change.project); }
      catch (e) { H.toast(e.message, 'error'); }
      return;
    }
    if (c) { await patch(c.id, change); return; }
    Object.assign(S.draft, change);
    H.composer.sync();
  }

  async function remove(id) {
    try {
      await H.api.remove(id);
      S.convs.delete(id);
      if (id === S.currentId) newChat();
      H.sidebar.schedule();
    } catch (e) { H.toast(e.message, 'error'); }
  }


  async function messageAction(turn, mode, messageId = turn.messages?.[0]?.id ?? turn.id) {
    const id = turn.conversationId;
    const input = { mode, turnId: turn.id, messageId };
    try {
      if (mode !== 'switch') {
        const view = await H.api.rewindPreview(id, turn.id);
        if (S.currentId !== id) return;
        if (mode === 'edit') { stream.edit(turn, messageId, input, view); return; }
        const preview = H.turnViews.rewind(rewindDetails(view), {
          following: S.turns.slice(S.turns.findIndex(t => t.id === turn.id) + 1).length,
          hasFiles: view.files.length > 0 || rewindBlocked(view),
        });
        const label = { regenerate: '重新生成', retract: '撤回' }[mode];
        let ok, revertFiles;
        try {
          ok = await H.confirm({ title: label, body: preview.body, ok: label, danger: mode === 'retract' });
          revertFiles = preview.view.revertFiles();
        } finally { await preview.dispose(); }
        if (!ok || S.currentId !== id) return;
        if (revertFiles && rewindBlocked(view)) { H.toast('文件回溯已停止。仅操作对话时请取消文件选项。', 'error'); return; }
        input.revertFiles = revertFiles;
        if (revertFiles) input.revision = view.revision;
      }
      const r = await H.api.rewind(id, input);
      if (S.currentId !== id) return;
      await open(id);
      if (r.conflicts?.length) H.alertList('部分文件未还原', '以下文件在操作前已被修改。', r.conflicts);
      if (mode === 'retract' && await H.confirm({ title: '已撤回', body: '可以恢复这段对话。已撤销的文件改动不会重做。', ok: '恢复对话' })) {
        await H.api.rewind(id, { mode: 'switch', turnId: turn.id }); if (S.currentId === id) await open(id);
      }
    } catch (error) { H.toast(error.message, 'error'); }
  }

  async function showLedger(id) {
    try {
      const { items } = await H.api.ledger(id);
      if (S.currentId !== id) return;
      let saving = false;
      const mutate = async (method, data, button) => {
        if (saving || S.currentId !== id) return;
        const dialog = body.closest('dialog');
        if (!dialog?.open) return;
        saving = true;
        button.disabled = true;
        try {
          await H.api.ledger(id, method, data);
          refreshLedgerChip();
          if (!dialog?.open || S.currentId !== id) return;
          dialog.querySelector('.modal-actions button:last-child')?.click();
          await showLedger(id);
        } catch (error) { H.toast(error.message, 'error'); }
        finally { saving = false; button.disabled = false; }
      };
      const locate = turnId => {
        const turn = turnEls.get(turnId);
        if (!turn) { H.toast('原始消息不在当前显示范围'); return; }
        body.closest('dialog')?.querySelector('.modal-actions button:last-child')?.click();
        turn.scrollIntoView({ block: 'start' });
      };
      const ledger = H.turnViews.ledger(items, mutate, locate);
      const { body } = ledger;
      try {
        await H.confirm({ title: '需求 ' + ledgerCount(items), body, ok: '关闭', cancelLabel: null });
      } finally { await ledger.dispose(); }
    } catch (error) { H.toast(error.message, 'error'); }
  }

  H.actions = {
    newChat, open, send, abort, undo, undoLast, compact, patch, patchCurrent, remove, rememberProject, importCopy,
    messageAction, showLedger, decidePlan, showPlan, answerQuestion, retry: t => messageAction(t, 'regenerate'),
    continueTurn, isLastTurn: t => S.turns[S.turns.length - 1] === t,
  };

  /* ---------- boot ---------- */
  function applyBootstrap(b) {
    S.settings = b.settings || null;
    S.protectedRootsFloor = b.protectedRootsFloor || [];
    S.models = b.models || [];
    S.relayOrder = Object.freeze([...(b.relayOrder ?? [])]);
    S.convs = new Map((b.conversations || []).map(c => [c.id, c]));
    S.recentProjects = b.recentProjects || [];
    S.projects = b.projects || [];
    S.commands = b.commands || [];
    S.agents = b.agents || [];
    S.version = b.version || '';
    H.applyAppearance();
  }

  function showFatal(message) {
    stream.status('fatal', '无法加载工作台：' + message);
    setConn('retry');
  }

  async function boot() {
    // Overlap the read-only bootstrap with local component registration.
    const bootstrap = H.api.bootstrap().then(value => ({value}), error => ({error}));
    chat = $('chat');
    scroller = $('chat-scroll');
    $('requirements-chip').onclick = () => showLedger(S.currentId);
    H.fillIcons(document);
    H.applyAppearance();
    app = $('app');
    if (H.presentation?.activate(app)) $('composer-wrap').prepend($('to-bottom'));
    else H.layout.init();
    H.sidebar.init();
    outline = H.sidebar.installOutline({chat,scroller,turnEls,jumpTurn});
    H.assistant?.init();
    H.panels.init();
    H.composer.init();
    H.settings.init();
    H.shortcuts.init();

    const toBottom = $('to-bottom');
    scroller.addEventListener('scroll', () => {
      // Allow fractional-pixel rounding at the bottom, but respect small upward scrolls.
      const atBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 1;
      S.pinned = atBottom;
      toBottom.hidden = atBottom;
    }, { passive: true });
    const followResize = new ResizeObserver(() => { if (S.pinned) scroller.scrollTop = scroller.scrollHeight; });
    followResize.observe(chat);
    followResize.observe(scroller);
    toBottom.addEventListener('click', () => { S.pinned = true; scroller.scrollTop = scroller.scrollHeight; toBottom.hidden = true; });
    document.addEventListener('visibilitychange', () => {
      const c = H.current();
      if (document.visibilityState === 'visible' && c && c.unread) void markRead(c.id);
    });

    try {
      const result = await bootstrap;
      if ('error' in result) throw result.error;
      applyBootstrap(result.value);
    } catch (e) { showFatal(e.message); return; }
    H.sidebar.render();
    const last = localStorage.getItem('zh.v2.current');
    if (last && S.convs.has(last)) void open(last); else newChat();
    startEvents();
    $('btn-insights')?.removeAttribute('disabled');
  }

  void boot();
})();
