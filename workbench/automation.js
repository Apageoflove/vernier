/* Local automation dashboard. The backend owns run state, visibility and decisions. */
(() => {
  'use strict';
  const H = window.H;
  const h = H.h;
  const tab = document.getElementById('automation-tab');
  const chatTab = document.getElementById('chat-tab');
  const controlCenter = document.getElementById('btn-control-center');
  const view = document.getElementById('automation-view');
  const chat = document.getElementById('chat-view');
  const center = document.getElementById('center');
  if (!tab || !chatTab || !view || !chat || !center) return;

  const states = {
    queued: '待派', running: '执行中', resumed: '已续跑', waiting: '挂起等批',
    completed: '已完成', failed: '失败', circuit: '熔断', parked: '已搁置', aborted: '已取消', incomplete: '未完成',
  };
  const decisions = { admitted: '已派发', coalesced: '已合流', filtered: '已筛除' };
  const eventStates = { matched: '已命中', unmatched: '未命中', filtered: '已筛除' };
  const filters = { disabled: '规则停用', 'condition-mismatch': '条件不符', 'hop-limit': '跳数超限' };
  const groups = [
    ['执行中', ['queued', 'running', 'resumed']],
    ['等我拍板', ['waiting']],
    ['已结束', ['completed', 'failed', 'circuit', 'parked', 'aborted', 'incomplete']],
  ];
  const { facts, metrics } = H.runWhy;
  const button = (caption, onclick, props = {}) => h('button', { type: 'button', class: 'btn', text: caption, onclick, ...props });
  const empty = text => h('p', { class: 'automation-meta', text });
  const heading = (id, title, ...children) => h('section', { id, class: 'automation-section', 'aria-labelledby': `${id}-title` },
    h('h2', { id: `${id}-title`, text: title, tabindex: -1 }), children);
  const stamp = at => new Date(at).toLocaleString();
  const newest = (items, field) => [...items].sort((a, b) => b[field] - a[field]);
  const badge = (state, names) => h('span', { class: 'automation-badge', dataset: { state }, text: names[state] || state });
  const board = h('div', { class: 'automation-board' });
  const events = h('div');
  const inbox = h('div');
  const approvalsStatus = h('p', { class: 'automation-message', role: 'status' });
  const overviewStatus = h('p', { class: 'automation-message', role: 'status', text: '等待加载自动化数据' });
  const refreshButton = button('刷新', () => { void refresh(); });
  const rulesSection = heading('automation-rules', '规则编辑器');
  const whySection = heading('automation-why', '轮次溯源');
  const rules = H.automationRules(rulesSection, refresh);
  const why = H.runWhy.mount(whySection, { query: queryForScope, actions: run => h('div', { class: 'automation-actions' },
    sourceLink(run), sessionLink('打开产出', run.conversationId, run.turnId)) });
  const scopeControl = h('select', { 'aria-label': '中台范围', onchange: () => { void refresh(); } },
    [['session', '当前会话'], ['project', '当前项目'], ['all', '全部']]
      .map(([value, text]) => h('option', { value, text })));
  const scopeLabel = h('span', { class: 'automation-meta' });
  let activeQuery = null;
  let scopeVersion = 0;
  let navigation = 0;
  let current = null;
  let request = 0;
  let refreshTimer;
  const pending = new Set();
  const settled = new Set();

  const missionId = 'automation-mission';
  const summaryHost = h('div', { hidden: true });
  const newMission = () => live && !!document.documentElement?.dataset?.presentation;
  let lastSnapshotAt = 0;
  /** Block all old controls while waiting for a scope-matched snapshot or cursor acknowledgement. */
  function setWaiting(stale) {
    if (missionConnection) missionConnection.stale = stale;
    operations.inert = stale;
    missionRetry.disabled = stale;
    operations.setAttribute('aria-busy', String(stale));
  }
  const missionList = h('ol', { class: 'automation-list' });
  const missionEmpty = h('p', { class: 'automation-meta', hidden: true, text: '此范围没有可显示的轮次' });
  const missionConnectionStatus = h('p', { class: 'automation-message', role: 'status' });
  const missionActionStatus = h('p', { class: 'automation-message', role: 'status', tabindex: -1 });
  const missionRetry = button('重试上次操作', () => {
    const attempt = missionLatest.get(missionQuery);
    if (attempt?.phase === 'retry') void sendMissionAttempt(attempt);
  }, { hidden: true });
  const missionLabels = { approve: '同意', deny: '拒绝', answer: '提交回答', steer: '提交调整', skip: '跳过工具', pause: '暂停', resume: '恢复', cancel: '取消轮次' };
  const missionOutcomes = {
    applied: '操作已执行。', duplicate: '此操作已执行，已确认原回执。', conflict: '此轮次已有冲突操作，请查看最新状态。',
    stale: '操作已过期，请查看最新轮次。', forbidden: '此操作不可用，权限或会话范围已变化。',
    invalid: '操作内容无效，请查看最新轮次。', unavailable: '操作暂不可用，可以重试。',
    unconfirmed: '执行结果未确认，可以重试同一请求。',
  };
  let missionQuery = null;
  let missionCursor = null;
  let missionConnection = null;
  let missionRows = new Map();
  const missionNodes = new Map();
  const missionDrafts = new Map();
  const missionAttempts = new Map();
  const missionLatest = new Map();
  let live = false;
  let selectedKey = null;
  let detailRow, operationKey;
  let batch;
  const phases = { thinking: '思考中', streaming: '输出中', tool_running: '使用工具', awaiting_approval: '等待审批',
    awaiting_answer: '等待回答', verifying: '验证中', rerouting: '重新分工', fallback: '备用通道',
    self_evaluating: '自评中', idle: '空闲', blocked: '受阻', paused: '暂停', cancelled: '已取消' };
  const search = h('input', { type: 'search', placeholder: '搜索会话、项目或输出', 'aria-label': '搜索会话', oninput: renderMission });
  const mode = h('select', { 'aria-label': '会话模式', onchange: renderMission },
    ['全部模式', 'Coding', 'Bunny', 'Bot'].map((text, index) => h('option', { value: index ? text : '', text })));
  const waitingOnly = h('input', { type: 'checkbox', onchange: renderMission });
  const tally = h('span', { class: 'automation-meta' });
  const filtersBar = h('div', { class: 'mission-filters', hidden: true }, search, mode,
    h('label', {}, waitingOnly, h('span', { text: '只看待我处理' })), tally);
  const report = h('div', { class: 'mission-report' });
  const operations = h('div', { class: 'automation-actions mission-operations' });
  const detailPane = h('section', { class: 'mission-detail', 'aria-label': '会话详情', hidden: true }, report, operations);
  const deck = h('div', { class: 'mission-deck' }, missionList, detailPane);

  const dashboardTitle = h('h1', { text: '中台', tabindex: -1 });
  const sections = [
    ['automation-runs', '轮次看板', '查找会话轮次、自动化结果、专项试跑和验证。'],
    [missionId, '运行控制', '查看会话进展，处理审批或调整正在执行的任务。'],
    ['automation-inbox', '审批收件箱', '查看待审批动作，并打开对应轮次。'],
    ['automation-events', '事件流', 'Git 提交、文件变化、定时器等触发信号，以及它们是否命中了规则。'],
    ['automation-rules', '规则编辑器', '设定“发生什么事 → 自动让Trutina做什么”，例如每天 9 点总结昨天的改动。'],
    ['automation-why', '轮次溯源', '查看某一轮为什么用这个模型、注入了哪些上下文、花了多少。排查问题时才需要。'],
  ];
  const panes = new Map([
    ['automation-runs', heading('automation-runs', '轮次看板', board)],
    [missionId, heading(missionId, '运行控制', missionConnectionStatus,
      h('div', { class: 'automation-actions' }, missionActionStatus, missionRetry), summaryHost, filtersBar, missionEmpty, deck)],
    ['automation-inbox', heading('automation-inbox', '审批收件箱', approvalsStatus, inbox)],
    ['automation-events', heading('automation-events', '事件流', events)],
    ['automation-rules', rulesSection], ['automation-why', whySection],
  ]);
  const navButtons = new Map();
  function select(id) {
    for (const [key, pane] of panes) pane.hidden = key !== id;
    for (const [key, b] of navButtons) b.setAttribute('aria-current', String(key === id));
    view.scrollTop = 0;
    syncMission();
  }
  const nav = h('nav', { class: 'automation-nav', 'aria-label': '中台分区' }, sections.map(([id, title, hint]) => {
    const b = h('button', { type: 'button', class: 'automation-nav-item', onclick: () => select(id) }, h('strong', { text: title }), h('span', { text: hint }));
    navButtons.set(id, b);
    return b;
  }));
  for (const [id, , hint] of sections) panes.get(id).querySelector('h2')?.after(h('p', { class: 'automation-hint', text: hint }));
  view.append(h('div', { class: 'automation-shell' },
    h('header', { class: 'automation-header' }, dashboardTitle,
      h('div', { class: 'automation-actions' }, scopeControl, scopeLabel, refreshButton)),
    overviewStatus,
    h('div', { class: 'automation-layout' }, nav, h('div', { class: 'automation-pane' }, [...panes.values()]))));
  select('automation-runs');

  function activate(automation, openLive = false) {
    H.knowledge?.hide();
    H.plugins?.hide();
    H.insights?.hide();
    const changed = view.hidden === automation;
    if (automation && changed) H.composer.dismissPopups();
    view.hidden = !automation;
    chat.hidden = automation;
    chatTab.setAttribute('aria-selected', String(!automation));
    tab.setAttribute('aria-selected', String(automation));
    chatTab.tabIndex = automation ? -1 : 0;
    tab.tabIndex = automation ? 0 : -1;
    if (automation) controlCenter?.setAttribute('aria-current', 'page');
    else controlCenter?.removeAttribute('aria-current');
    if (automation && (changed || openLive)) {
      if (live !== openLive) {
        stopMission();
        missionQuery = null;
        live = openLive;
        filtersBar.hidden = !live;
        deck.dataset.live = String(live);
      }
      scopeControl.value = openLive ? 'all' : 'session';
      select(openLive ? missionId : 'automation-runs');
      void refresh();
    } else if (!automation && changed) {
      stopMission();
      ++request;
      ++scopeVersion;
      ++navigation;
      activeQuery = null;
      why.reset();
    }
  }
  H.automation = {
    showChat: () => activate(false),
    isActive: () => !view.hidden,
    refreshIfActive: () => { if (!view.hidden) void refresh(); },
  };
  chatTab.addEventListener('click', () => activate(false));
  tab.addEventListener('click', () => activate(true));
  controlCenter?.addEventListener('click', () => {
    activate(true, true);
    H.layout.closeNarrowLeft();
    view.scrollTop = 0;
    dashboardTitle.focus({ preventScroll: true });
  });
  for (const button of [chatTab, tab]) button.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const automation = event.key === 'End' || (event.key !== 'Home' && button === chatTab);
    activate(automation);
    (automation ? tab : chatTab).focus();
  });

  function openWhy(runId) {
    select('automation-why');
    void why.show(runId);
    why.focus();
  }

  function queryForScope() {
    const scope = scopeControl.value;
    const query = new URLSearchParams({ scope });
    const id = H.state.currentId;
    const conversation = H.state.convs.get(id);
    const selected = H.state.selectedProject;
    if (scope === 'project' && selected && (!conversation || selected !== conversation.project)) {
      const project = H.state.projects?.find(item => H.projectsLogic.samePath(item.path, selected));
      if (project) query.set('projectId', project.id);
    } else if (scope !== 'all' && id) {
      query.set('conversationId', id);
    }
    return query.toString();
  }

  /** Retire the connection before aborting it, since its last callback may already be queued. */
  function stopMission() {
    batch = null;
    const previous = missionConnection;
    missionConnection = null;
    previous?.handle?.stop();
    if (previous) {
      missionActionStatus.textContent = '';
      missionRetry.hidden = true;
    }
  }

  /** Only the visible section owns a stream. Reopening the same scope resumes from its last server cursor. */
  function syncMission() {
    if (view.hidden || panes.get(missionId).hidden || document.hidden) {
      stopMission();
      return;
    }
    const query = queryForScope();
    if (query === missionQuery && missionConnection) return;
    stopMission();
    if (query !== missionQuery) {
      lastSnapshotAt = 0;
      missionQuery = query;
      missionCursor = null;
      missionRows = new Map();
      selectedKey = null;
      search.value = '';
      waitingOnly.checked = false;
      mode.value = '';
      renderMission();
    }
    if (!missionCursor) missionConnectionStatus.textContent = '正在读取轮次…';
    const connection = { scope: Object.fromEntries(new URLSearchParams(query)), query };
    missionConnection = connection;
    setWaiting(newMission());
    renderMissionAction();
    connection.handle = H.openEvents({
      announce: false, getBody: () => ({ since: { mission: connection.scope, cursor: missionCursor, ...(live && { live: true }) } }),
      onEvent(event) {
        if (missionConnection === connection && queryForScope() === query) updateMission(event);
      },
      onState(state, attempt, error) {
        if (missionConnection !== connection || queryForScope() !== query) return;
        if (state === 'retry' && attempt === 0) {
          batch = null;
          missionConnectionStatus.textContent = error ? `连接中断，正在重试。${error.message}` : '连接中断，正在重试。';
          if (newMission()) {
            setWaiting(true);
            if (lastSnapshotAt) missionConnectionStatus.textContent += ' 上次更新 ' + stamp(lastSnapshotAt);
          }
        } else if (state === 'open') {
          missionConnectionStatus.textContent = newMission() && connection.stale ? '正在同步会话状态…' : missionCursor ? '' : '正在读取轮次…';
        }
      },
    });
  }

  // Live frames replace the latest turn per session. Legacy history can contain many turns.
  const missionRowKey = row => live ? row.conversationId : JSON.stringify([row.conversationId, row.turnId]);
  const missionCardKey = card => JSON.stringify([missionQuery, card.action, card.conversationId, card.turnId, card.resourceId, card.expectedVersion]);

  /** Keep the last submitted request available independently of the rows returned by SSE. */
  function renderMissionAction() {
    const attempt = missionLatest.get(missionConnection.query);
    const message = attempt?.message ?? '';
    if (missionActionStatus.textContent !== message) missionActionStatus.textContent = message;
    const showRetry = attempt?.phase === 'retry';
    if (!showRetry && document.activeElement === missionRetry) missionActionStatus.focus({ preventScroll: true });
    missionRetry.hidden = !showRetry;
  }

  /** Retire every capability from the previous permission boundary, including a focused draft. */
  function clearLiveScope() {
    batch = null;
    missionRows.clear(); missionCursor = null; selectedKey = null;
    missionDrafts.clear(); missionAttempts.clear(); missionLatest.clear();
    missionActionStatus.textContent = ''; missionRetry.hidden = true;
    renderMission();
  }

  /** Reopen without a cursor after a gap. An invalid initial snapshot must not create a tight retry loop. */
  function lostInterval() {
    if (!live) { batch = null; return; }
    const resume = !!missionCursor;
    stopMission();
    clearLiveScope();
    if (resume) syncMission();
    else missionConnectionStatus.textContent = '会话快照不完整，请重新打开中台。';
  }

  /** Snapshots replace the scope, while deltas carry complete per-turn replacements in one generation. */
  function updateMission(event) {
    const { kind, cursor, chunk } = event ?? {};
    let rows = event?.rows;
    if (!Array.isArray(rows) || !cursor || typeof cursor.generation !== 'string' || typeof cursor.scope !== 'string'
      || !Number.isSafeInteger(cursor.watermark) || !['snapshot', 'delta'].includes(kind)) return lostInterval();
    const sameStream = missionCursor?.generation === cursor.generation && missionCursor.scope === cursor.scope
      && missionCursor.aclVersion === cursor.aclVersion;
    if (live) {
      const { schemaVersion, eventId, fromSeq, toSeq } = event;
      if (schemaVersion !== 1 || typeof eventId !== 'string' || !eventId || !cursor.scope || !cursor.generation
          || typeof cursor.aclVersion !== 'string' || !cursor.aclVersion || toSeq !== cursor.watermark
          || !Number.isSafeInteger(fromSeq) || fromSeq < 0 || toSeq < fromSeq) return lostInterval();
      if (kind === 'delta') {
        if (!sameStream) return lostInterval();
        // An empty delta at the previous watermark is a normal reconnect acknowledgment.
        if (toSeq <= missionCursor.watermark) {
          if (newMission() && toSeq === missionCursor.watermark && !rows.length && !chunk) {
            setWaiting(false);
            missionConnectionStatus.textContent = '';
          }
          return;
        }
        if (fromSeq !== missionCursor.watermark + 1) return lostInterval();
      } else if (fromSeq !== 0) return lostInterval();
      if (rows.some(row => !row?.conversationId || row.conversationId !== row.sessionId
          || !Number.isSafeInteger(row.rowVersion) || row.rowVersion < fromSeq || row.rowVersion > toSeq
          || !Array.isArray(row.controls) || !Array.isArray(row.approvals) || !Array.isArray(row.questions)
          || !Array.isArray(row.tools))) return lostInterval();
    }
    if ((kind === 'delta' && !sameStream) || (sameStream && cursor.watermark < missionCursor.watermark)) return;
    // Never show the old permission scope while a fresh snapshot is being assembled.
    if (missionCursor && !sameStream && live) clearLiveScope();
    if (chunk) {
      const identity = JSON.stringify([kind, cursor, chunk.total, event.eventId, event.fromSeq]);
      if (chunk.index === 0) batch = { identity, next: 0, rows: [] };
      if (batch?.identity !== identity || !Number.isSafeInteger(chunk.total) || chunk.total < 1 ||
          chunk.index !== batch.next || chunk.index >= chunk.total) return lostInterval();
      batch.rows.push(...rows);
      if (++batch.next !== chunk.total) return;
      rows = batch.rows;
    }
    batch = null;
    if (live && new Set(rows.map(missionRowKey)).size !== rows.length) return lostInterval();
    if (kind === 'snapshot') missionRows = new Map();
    for (const row of rows) missionRows.set(missionRowKey(row), row);
    missionCursor = cursor;
    if (newMission()) { lastSnapshotAt = Date.now(); setWaiting(false); }
    if (missionConnectionStatus.textContent) missionConnectionStatus.textContent = '';
    renderMission();
  }

  /** Keep keyed nodes in place where possible and restore the active control after a row replacement or move. */
  function renderMission() {
    summaryHost.hidden = !newMission();
    if (live) { renderLive(); return; }
    detailPane.hidden = true;
    const focus = missionList.contains(document.activeElement) ? document.activeElement : null;
    const focusKey = focus?.dataset.missionFocus;
    const selection = focus?.tagName === 'INPUT' ? [focus.selectionStart, focus.selectionEnd, focus.selectionDirection] : null;
    const rows = [...missionRows.values()].sort((a, b) => Number(b.waiting) - Number(a.waiting) || b.updatedAt - a.updatedAt);
    for (const [key, record] of missionNodes) {
      if (missionRows.has(key)) continue;
      record.node.remove();
      missionNodes.delete(key);
    }
    for (const [index, row] of rows.entries()) {
      const key = missionRowKey(row);
      const signature = JSON.stringify([row, row.controls.map(card => missionAttempts.get(missionCardKey(card))?.phase)]);
      let record = missionNodes.get(key);
      if (record?.signature !== signature) {
        record?.node.remove();
        record = { signature, node: missionRow(row, key) };
        missionNodes.set(key, record);
      }
      const before = missionList.children[index] ?? null;
      if (before !== record.node) missionList.insertBefore(record.node, before);
    }
    missionEmpty.hidden = rows.length > 0 || !missionCursor;
    if (focus && document.activeElement !== focus) {
      const target = [...missionList.querySelectorAll('[data-mission-focus]')].find(node => node.dataset.missionFocus === focusKey);
      (target ?? panes.get(missionId).querySelector('h2'))?.focus({ preventScroll: true });
      if (selection && target && selection[0] !== null) target.setSelectionRange?.(...selection);
    }
  }

  /** A list update never rebuilds the operator's form or transfers focus to a newly urgent row. */
  window.addEventListener('vernier:money',()=>{
    if(live){detailRow=undefined;renderLive();}
  });
  function renderLive() {
    const needle = (search.value || '').trim().toLocaleLowerCase();
    const all = [...missionRows.values()];
    if (newMission()) H.presentation.dashboard(summaryHost, all);
    const rows = all.filter(row => (!waitingOnly.checked || row.waiting) && (!mode.value || mode.value === modeName(row))
      && (!needle || [row.title, projectName(row.projectId), row.excerpt, row.expert]
        .some(value => typeof value === 'string' && value.toLocaleLowerCase().includes(needle))))
      .sort((a, b) => Number(b.waiting) - Number(a.waiting) || Number(b.state === 'running') - Number(a.state === 'running')
        || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    // Keep urgency and recency order within each project.
    if (newMission()) rows.sort((a,b) => projectName(a.projectId).localeCompare(projectName(b.projectId)));
    const keys = new Set(rows.map(missionRowKey));
    if (!keys.has(selectedKey)) selectedKey = rows.length ? missionRowKey(rows[0]) : null;
    tally.textContent = rows.length + ' 个会话 · ' + all.filter(row => row.waiting).length + ' 个待处理';
    for (const [key, item] of missionNodes) {
      if (!keys.has(key) || !item.open) { item.node.remove(); missionNodes.delete(key); }
    }
    for (const [index, row] of rows.entries()) {
      const key = missionRowKey(row);
      let item = missionNodes.get(key);
      if (!item) {
        const title = h('strong'), phase = h('span', { class: 'mission-phase' });
        const meta = h('span'), state = h('span', { class: 'mission-state' });
        const excerpt = h('span', { class: 'mission-excerpt' });
        const open = h('button', { type: 'button', class: 'mission-select', onclick: () => {
          selectedKey = key; renderMission();
        } }, h('small', { class: 'mission-heading' }, meta, state),
        h('span', { class: 'mission-heading' }, title, phase), excerpt);
        item = { title, state, phase, meta, excerpt, open, node: h('li', { dataset: { missionRow: key } }, open) };
        missionNodes.set(key, item);
      }
      const set = (el, value) => { if (el.textContent !== value) el.textContent = value; };
      set(item.title, row.title);
      const state = missionState(row), phase = phaseName(row);
      set(item.state, state);
      set(item.phase, phase === state ? '' : phase);
      set(item.meta, projectName(row.projectId) + '  /  ' + modeName(row));
      if (newMission()) {
        item.node.classList.toggle('project-start', !index || row.projectId !== rows[index-1].projectId);
        set(item.meta, [projectName(row.projectId), row.modelId || modeName(row), Number.isFinite(row.updatedAt) && stamp(row.updatedAt)].filter(Boolean).join(' · '));
      }
      set(item.excerpt, row.approvals[0]?.summary || row.questions[0]?.question || row.tools[0]?.name || row.excerpt || '暂无可见输出');
      item.open.setAttribute('aria-pressed', String(selectedKey === key));
      item.open.dataset.waiting = String(Boolean(row.waiting));
      const before = missionList.children[index] ?? null;
      if (before !== item.node) missionList.insertBefore(item.node, before);
    }
    missionEmpty.hidden = !!rows.length || !missionCursor;
    missionEmpty.textContent = all.length ? '没有符合筛选条件的会话' : '此范围没有可显示的会话';
    detailPane.hidden = !rows.length;
    const row = missionRows.get(selectedKey);
    if (!row) {
      report.replaceChildren(); operations.replaceChildren();
      operationKey = detailRow = undefined;
      return;
    }
    if (detailRow !== row) {
      detailRow = row;
      const percent = (value, count, total) => !Number.isFinite(value) ? null
        : value + '%' + (Number.isFinite(count) && total > 0 ? ' · ' + count + ' / ' + total : '');
      const receipt = row.receipt;
      const result = { applied: '已执行', stale: '已过期', unconfirmed: '待核对' };
      const facts = [['执行者', (row.dispatched&&row.expert) || (row.children?.length ? '主会话与子任务' : '主会话')],
        ['建议角色',!row.dispatched?row.expert:null], ['专家指纹', row.fingerprint?.slice(0,12)], ['路由', ({turn:'当前轮次',resume:'恢复会话',fallback:'备用模型','automation-rule':'定时规则'})[row.why] || row.why],
        ['原模型',row.originalModelId!==row.modelId?row.originalModelId:null], ['当前模型', row.modelId], ['兜底', row.fallback],
        ['写入范围', row.lease], ['待执行调整', row.queuedSteers||null], ['本轮费用',row.billing?.costs?.length ? (H.formatCharges?.(row.billing.costs)??row.billing.costs.map(c=>c.currency+' '+c.amount).join(' + '))+(row.billing.missing?' +':'') : null],
        ['上下文', percent(row.contextPercent,row.contextTokens,row.contextWindow)],
        ['缓存命中', percent(row.cachePercent,row.cacheRead,row.inputTokens)]];
      report.replaceChildren(h('div', { class: 'automation-row-head' }, h('h3', { text: row.title }), badge(row.state, { [row.state]: phaseName(row) })),
        empty([projectName(row.projectId), modeName(row), Number.isFinite(row.updatedAt) && stamp(row.updatedAt)].filter(Boolean).join(' · ')),
        ...row.approvals.map(item => h('p', { text: '审批 · ' + item.name + ' · ' + item.summary })),
        ...row.questions.map(item => h('p', { text: '待回答 · ' + item.question })),
        ...(receipt ? [empty([missionLabels[receipt.action],result[receipt.status] || '待核对',receipt.receiptId].join(' · '))] : []),
        ...row.tools.map(tool => h('p', { text: ['运行工具', tool.name, tool.progress].filter(Boolean).join(' · ') })),
        h('p', { class: 'mission-output', text: row.protocol ? '模型返回了未解析的工具请求，请在轮次中核对执行记录。' : row.excerpt || '暂无可见输出' }),
        ...(row.children || []).map(child => empty([child.agentType, child.modelId, phases[child.phase] || child.status].filter(Boolean).join(' · '))),
        h('dl', { class: 'automation-facts' }, facts.filter(([,value])=>value!=null&&value!=='').map(([key, value]) => [h('dt', { text: key }),
          h('dd', { text: String(value) })])));
    }
    const controls = row.controls.filter(card => Object.hasOwn(missionLabels, card.action));
    const key = JSON.stringify([selectedKey, row.turnId, row.questions, controls.map(card => [card, missionAttempts.get(missionCardKey(card))?.phase])]);
    if (key === operationKey) return;
    operationKey = key;
    operations.replaceChildren(button('打开轮次', () => viewSession(row.conversationId, row.turnId)),
      ...controls.map(card => missionControl(card, row)));
  }

  /** Display only modes identified by the host; ordinary workbench conversations use Coding. */
  function modeName(row) {
    return ({ bot: 'Bot', assistant: 'Bunny', bunny: 'Bunny', coding: 'Coding' })[String(row.mode).toLowerCase()] || 'Coding';
  }

  /** Pausing is an independent user control, and takes precedence over the last emitted stage. */
  function phaseName(row) {
    return row.operatorPause === 'paused' ? '已暂停' : row.operatorPause === 'requested' ? '正在暂停'
      : phases[row.phase] || states[row.state] || '未上报';
  }

  /** Keep the operator state independent of the finer activity shown on live rows. */
  function missionState(row) {
    return row.operatorPause === 'paused' ? '已暂停' : row.operatorPause === 'requested' ? '正在暂停'
      : row.waiting ? '等待处理' : states[row.state] ?? (row.state === 'idle' ? phases.idle : row.state);
  }

  /** Display the host projection and offer only the actions it published for this turn. */
  function missionRow(row, key) {
    const controls = row.controls.filter(card => Object.hasOwn(missionLabels, card.action));
    const state = missionState(row);
    const detail = [projectName(row.projectId), Number.isFinite(row.updatedAt) && stamp(row.updatedAt),
      row.inFlightTools > 0 && `${row.inFlightTools} 个工具运行中`, row.queuedSteers > 0 && `${row.queuedSteers} 条调整待执行`].filter(Boolean);
    return h('li', { class: 'automation-record', dataset: { missionRow: key } },
      h('div', { class: 'automation-row-head' }, h('strong', { text: row.title }), badge(row.state, { [row.state]: state })),
      h('p', { class: 'automation-meta', text: detail.join(' · ') }),
      row.approvals.map(item => h('p', { text: `审批 · ${item.name} · ${item.summary}` })),
      row.questions.map(item => h('p', { text: `待回答 · ${item.question}` })),
      row.tools.length > 0 && empty(row.tools.map(item => item.name).join(' · ')),
      h('div', { class: 'automation-actions' },
        button('打开轮次', () => viewSession(row.conversationId, row.turnId), { dataset: { missionFocus: key } }),
        controls.map(card => missionControl(card, row))));
  }

  /** Associate each action with its resource and preserve a pending steer payload across a retry. */
  function missionControl(card, row) {
    const key = missionCardKey(card);
    const attempt = missionAttempts.get(key);
    const focus = JSON.stringify([card.action, card.conversationId, card.turnId, card.resourceId]);
    const caption = missionLabels[card.action];
    const resource = [...row.approvals, ...row.tools].find(item => item.id === card.resourceId);
    const props = { dataset: { missionFocus: focus }, 'aria-label': resource ? `${caption} ${resource.name}` : caption,
      'aria-disabled': attempt?.phase === 'pending' || attempt?.phase === 'done' ? 'true' : null };
    if (card.action !== 'steer' && card.action !== 'answer') return button(caption, () => void submitMission(card), props);
    const question = card.action === 'answer' && row.questions.find(item => item.id === card.resourceId);
    if (card.action === 'answer' && (!question || !live)) return null;
    const field = { 'aria-label': question ? '回答 · ' + question.question : '调整指令', required:true,
      dataset:{ missionFocus: `${focus}:input` }, oninput:event => missionDrafts.set(key,event.target.value) };
    const input = question?.choices?.length
      ? h('select', { ...field, disabled:!!attempt }, h('option',{value:'',text:'请选择'}),
        question.choices.map(value => h('option',{ value,text:value })))
      : h('input', { ...field,type:'text', maxlength:16000, readonly:!!attempt });
    input.value = attempt?.command.text ?? missionDrafts.get(key) ?? '';
    return h('form', { class: 'automation-actions', onsubmit: event => {
      event.preventDefault();
      void submitMission(card, input.value.trim());
    } }, input, button(caption, null, { ...props, type: 'submit' }));
  }

  /** Require a currently published card before constructing a command. */
  function submitMission(card, text) {
    if (newMission() && missionConnection?.stale) return;
    const connection = missionConnection;
    const key = missionCardKey(card);
    const row = missionRows.get(missionRowKey(card));
    if (!connection || connection.query !== queryForScope() || !row?.controls.some(item => missionCardKey(item) === key)) return;
    let attempt = missionAttempts.get(key);
    if (attempt && attempt.phase !== 'retry') return;
    if (!attempt) {
      if (card.action === 'answer' && !text) { missionActionStatus.textContent = '请先填写回答。'; return; }
      if (card.action === 'steer' && !text) { missionActionStatus.textContent = '请输入调整指令。'; return; }
      const { action, conversationId, turnId, resourceId, expectedVersion } = card;
      attempt = { query: connection.query, scope: connection.scope,
        command: { action, conversationId, turnId, resourceId, expectedVersion, idempotencyKey: crypto.randomUUID(),
        ...((action === 'steer' || action === 'answer') && { text }) } };
      missionAttempts.set(key, attempt);
    }
    void sendMissionAttempt(attempt);
  }

  /** Replay the submitted request in its original scope even if the host has retired the card. */
  async function sendMissionAttempt(attempt) {
    if (newMission() && missionConnection?.stale) return;
    const { query, scope, command } = attempt;
    if (missionConnection?.query !== query || queryForScope() !== query || view.hidden || panes.get(missionId).hidden || document.hidden) return;
    missionLatest.set(query, attempt);
    attempt.phase = 'pending';
    attempt.message = '正在提交操作…';
    renderMissionAction();
    renderMission();
    let result;
    try { ({ status: result } = await H.api.missionAct(scope, command)); }
    catch (error) {
      result = Object.hasOwn(missionOutcomes, error.message) ? error.message
        : error.status === 401 || error.status === 403 ? 'forbidden' : error.status === 400 ? 'invalid' : 'unavailable';
    }
    if (!Object.hasOwn(missionOutcomes, result)) result = 'unconfirmed';
    attempt.phase = result === 'unavailable' || result === 'unconfirmed' ? 'retry' : 'done';
    attempt.message = missionOutcomes[result];
    if (missionConnection?.query === query && queryForScope() === query) {
      renderMissionAction();
      renderMission();
    }
  }

  async function viewSession(conversationId, turnId) {
    const latest = ++navigation;
    const version = scopeVersion;
    try {
      if (!H.state.convs.has(conversationId)) {
        const { conversation } = await H.api.conversation(conversationId);
        if (latest !== navigation || version !== scopeVersion || view.hidden || activeQuery !== queryForScope()) return;
        if (conversation.id !== conversationId) throw new Error('会话响应与所选轮次不匹配');
        H.state.convs.set(conversation.id, conversation);
      }
      await H.actions.open(conversationId, { turnId });
    } catch (error) {
      if (latest === navigation && version === scopeVersion) H.toast(error.message, 'error');
    }
  }

  function sessionLink(caption, conversationId, turnId) {
    return conversationId ? button(caption, () => viewSession(conversationId, turnId)) : null;
  }
  function sourceLink(row) {
    return sessionLink('打开来源', row.sourceConversationId, row.sourceTurnId);
  }
  const projectName = id => H.state.projects?.find(project => project.id === id)?.name ?? id ?? '未关联';
  const agentStates = { running: '执行中', completed: '已完成', failed: '失败', killed: '已取消' };
  const verificationStates = { passed: '验证通过', failed: '验证失败', unverified: '尚未验证' };
  function chatCard(run) {
    return h('article', { class: 'automation-record', dataset: { runId: run.id } },
      h('div', { class: 'automation-row-head' }, h('strong', { text: plainTitle(run.title) }), badge(run.state, states)),
      empty(`${run.origin?.startsWith('cron:') ? '定时会话' : run.origin?.startsWith('bot:') ? '机器人会话' : '会话轮次'} · ${stamp(run.updatedAt)}`),
      facts([['项目', projectName(run.projectId)], ['模型', run.modelId], ['耗时与用量', metrics(run) || null]]),
      run.agents?.length > 0 && h('ul', {}, run.agents.map(agent => h('li', { text:
        [agent.role, agentStates[agent.status] ?? agent.status, agent.verdict].filter(Boolean).join(' · ') }))),
      verificationStates[run.verification] && empty(verificationStates[run.verification]),
      h('div', { class: 'automation-actions' }, sessionLink('打开轮次', run.conversationId, run.turnId)));
  }

  function runCard(run) {
    if (run.kind === 'chat') return chatCard(run);
    return h('article', { class: 'automation-record', dataset: { runId: run.id } },
      h('div', { class: 'automation-row-head' }, h('strong', { text: run.rule.id }), badge(run.state, states)),
      h('p', { class: 'automation-meta', text: `v${run.rule.version} · ${run.id}` }),
      facts([['项目', projectName(run.projectId)], ['动作性质', run.dispatch === 'local.model' ? '本机模型生成 · 逐次审批' : run.dispatch === 'local.record' ? '仅记录 · 不执行技能' : null], ['承接会话', run.sessionId], ['档位 / 规则选定模型', [run.tier, run.modelId].filter(Boolean).join(' / ') || null],
        ['耗时与用量', metrics(run) || null], ['横向跳数', run.hop]]),
      run.detail && h('p', { class: 'automation-meta', text: run.detail }),
      h('div', { class: 'automation-actions' }, button('查看溯源', () => openWhy(run.id)),
        sourceLink(run), sessionLink('打开产出', run.conversationId, run.turnId)));
  }


  const plainTitle = value => String(value||'无标题').replace(/!?\[([^\]]+)\]\([^)]+\)/g,'$1')
    .replace(/(^|\n)\s*(?:#{1,6}|>|[-+*])\s+/g,' ').replace(/[*`~]+|__+/g,'').replace(/\s+/g,' ').trim();
  const archiveKey='trutina.archivedRuns';
  let archived=new Set(),page=0;
  try { archived=new Set(JSON.parse(localStorage.getItem(archiveKey)||'[]')); } catch { /* private browser */ }
  const filter=h('input',{type:'search',class:'input',placeholder:'搜索标题、项目或模型','aria-label':'搜索已结束轮次',oninput:resetPage});
  const stateFilter=h('select',{'aria-label':'筛选轮次状态',onchange:resetPage},
    ['全部','已完成','已暂停','已取消','失败','已归档'].map(text=>h('option',{text,value:text})));
  function resetPage(){page=0;renderHistory();}
  const historyRows=h('div');
  const historyHead=h('h3');
  const ended=h('section',{class:'automation-lane history-lane','aria-label':'已结束'},historyHead,
    h('div',{class:'automation-actions history-tools'},filter,stateFilter,
      button('归档已取消',()=>batchArchive(false)),button('归档 30 天前',()=>batchArchive(true))),historyRows);
  let finished=[];
  const nameOf=r=>plainTitle(r.title||r.rule?.id);
  const labelOf=r=>r.paused||['circuit','parked','incomplete'].includes(r.state)?'已暂停':states[r.state];
  function archive(rows,restore=false){
    const next=new Set(archived);
    for(const r of rows)restore?next.delete(r.id):next.add(r.id);
    try{localStorage.setItem(archiveKey,JSON.stringify([...next]));archived=next;renderHistory();}
    catch{overviewStatus.textContent='本机归档保存失败，请检查存储空间。';}
  }
  async function batchArchive(old){
    const rows=finished.filter(r=>!archived.has(r.id)&&(old?r.updatedAt<Date.now()-30*86400000:labelOf(r)==='已取消'));
    if(!rows.length){overviewStatus.textContent='没有符合条件的记录';return;}
    if(await H.confirm({title:'归档 '+rows.length+' 条记录',body:'仅隐藏本机看板中当前范围的匹配记录，可在已归档中恢复。',ok:'归档'})) archive(rows);
  }
  function renderHistory(){
    const restore=stateFilter.value==='已归档',q=String(filter.value||'').trim().toLowerCase();
    const rows=finished.filter(r=>archived.has(r.id)===restore&&(restore||!stateFilter.value||stateFilter.value==='全部'||labelOf(r)===stateFilter.value)
      &&[nameOf(r),projectName(r.projectId),r.modelId].join(' ').toLowerCase().includes(q));
    const pages=Math.max(1,Math.ceil(rows.length/15));
    page=Math.min(page,pages-1);
    historyHead.textContent=(restore?'已归档':'Completed')+' · '+rows.length;
    historyRows.replaceChildren(...rows.slice(page*15,page*15+15).map(r=>{
      const details=h('details',{},h('summary',{title:nameOf(r),text:nameOf(r)}));
      details.addEventListener('toggle',()=>{if(details.open&&details.childElementCount===1)details.append(runCard(r));});
      return h('div',{class:'history-row',dataset:{runId:r.id}},details,
        h('span',{class:'automation-badge',dataset:{state:r.state},text:labelOf(r)}),
        h('span',{class:'automation-meta',text:[projectName(r.projectId),r.modelId,metrics(r),stamp(r.updatedAt)].filter(Boolean).join(' · ')}),
        sessionLink('打开轮次',r.conversationId,r.turnId)||button('查看溯源',()=>openWhy(r.id)),
        button(restore?'恢复':'归档',()=>archive([r],restore)));
    }),!rows.length?empty('没有匹配的轮次'):h('div',{class:'automation-actions'},
      button('上一页',()=>{page--;renderHistory();},{disabled:page===0}),empty((page+1)+' / '+pages),
      button('下一页',()=>{page++;renderHistory();},{disabled:page+1===pages})));
  }
  function renderBoard(runs) {
    finished=runs.filter(r=>groups[2][1].includes(r.state));
    board.replaceChildren(...groups.slice(0,2).map(([title,group])=>{
      const items=runs.filter(r=>group.includes(r.state));
      return h('section',{class:'automation-lane','aria-label':title},h('h3',{text:(title==='执行中'?'Running':'Pending Approval')+' · '+items.length}),items.map(runCard));
    }),ended);
    renderHistory();
  }

  function renderEvents(items) {
    events.replaceChildren(items.length ? h('ol', { class: 'automation-list' }, items.map(item => h('li', { class: 'automation-record' },
      h('div', { class: 'automation-row-head' }, h('strong', { text: item.subject === 'local-workspace' ? '会话已创建' : item.subject }), badge(item.status, eventStates)),
      h('p', { class: 'automation-meta', text: `${stamp(item.receivedAt)} · ${item.source} / ${item.type} · ${item.id}` }),
      h('div', { class: 'automation-actions' }, empty(projectName(item.projectId)), sourceLink(item)),
      item.outcomes.length > 0 && h('ul', {}, item.outcomes.map(outcome => h('li', {},
        `${outcome.rule.id} v${outcome.rule.version} · ${decisions[outcome.status]}${outcome.reason ? ` · ${filters[outcome.reason] || outcome.reason}` : ''}`,
        outcome.runId && button('查看溯源', () => openWhy(outcome.runId)))))))) : empty('此范围没有事件'));
  }

  function renderInbox() {
    if (!current) return;
    const { approvals, notices, chatApprovals } = current;
    const records = [
      ...(chatApprovals ?? []).map(item => ({ at: item.createdAt, content: h('li', { class: 'automation-record', dataset: { approval: item.id } },
        h('div', { class: 'automation-row-head' }, h('strong', { text: item.action }), badge('waiting', states)),
        h('p', { text: item.summary }), sessionLink('打开审批轮次', item.conversationId, item.turnId)) })),
      ...approvals.map(approval => ({ at: approval.createdAt, content: approvalCard(approval) })),
      ...notices.map(notice => ({ at: notice.createdAt, content: h('li', { class: 'automation-record' },
        h('div', { class: 'automation-row-head' }, h('strong', { text: notice.title }), badge('circuit', states)),
        h('p', { text: notice.detail }), h('p', { class: 'automation-meta', text: `${stamp(notice.createdAt)} · ${notice.runId}` }),
        button('查看溯源', () => openWhy(notice.runId)), sourceLink(notice)) })),
    ];
    inbox.replaceChildren(records.length ? h('ol', { class: 'automation-list' }, newest(records, 'at').map(item => item.content)) : empty('此范围没有待审批动作或熔断通知'));
  }

  function approvalCard(item) {
    const { digest, runId } = item;
    const submitted = settled.has(digest);
    const disabled = pending.has(digest);
    return h('li', { class: 'automation-record', dataset: { approval: digest } },
      h('div', { class: 'automation-row-head' }, h('strong', { text: item.action }), badge('waiting', states)),
      h('p', { text: item.summary }),
      facts([['动作步骤', item.stepId], ['审批人', item.ownerLabel], ['挂起存档', item.checkpointRef], ['轮次', runId], ['创建时间', stamp(item.createdAt)]]),
      h('div', { class: 'automation-actions' }, button('查看溯源', () => openWhy(runId)), sourceLink(item), submitted ? empty('决定已提交') : item.canDecide ? [
        button('批准一次', () => decide(item, 'approve'), { disabled }), button('拒绝', () => decide(item, 'reject'), { disabled }),
      ] : empty('等待负责人处理')));
  }

  async function decide(item, decision) {
    const { digest, runId, stepId } = item;
    if (pending.has(digest) || settled.has(digest)) return;
    const version = scopeVersion;
    pending.add(digest);
    renderInbox();
    try {
      const title = decision === 'approve' ? '确认批准本次动作' : '确认拒绝本次动作';
      if (!await H.confirm({ title, body: `${item.action} · ${stepId}\n${item.summary} · ${runId}`, ok: '提交决定' })) return;
      if (version !== scopeVersion || view.hidden || activeQuery !== queryForScope()) return;
      const active = current?.approvals.find(approval => approval.digest === digest);
      if (!active?.canDecide) { approvalsStatus.textContent = '审批已变化，请刷新查看。'; return; }
      await H.api.automationDecide(digest, { runId, stepId, decision });
      if (version !== scopeVersion) return;
      settled.add(digest);
      approvalsStatus.textContent = decision === 'approve' ? '批准已记录，等待轮次接续。' : '拒绝已记录。';
      await refresh();
    } catch (error) {
      if (version !== scopeVersion) return;
      approvalsStatus.textContent = error.message;
      if ([403, 404, 409].includes(error.status)) await refresh();
    } finally {
      pending.delete(digest);
      renderInbox();
    }
  }

  async function refresh() {
    if (view.hidden) return;
    syncMission();
    const query = queryForScope();
    if (query !== activeQuery) {
      activeQuery = query;
      ++scopeVersion;
      ++navigation;
      current = null;
      scopeLabel.textContent = '';
      approvalsStatus.textContent = '';
      overviewStatus.textContent = '正在加载中台数据…';
      board.replaceChildren();
      inbox.replaceChildren();
      events.replaceChildren();
      why.reset();
    }
    const latest = ++request;
    const visible = () => latest === request && !view.hidden && query === queryForScope();
    refreshButton.disabled = true;
    try {
      const data = await H.api.automationOverview(query);
      if (!visible()) return;
      current = data;
      const active = new Set(data.approvals.map(item => item.digest));
      for (const digest of settled) if (!active.has(digest)) settled.delete(digest);
      rules.update(data.rules);
      renderBoard(newest(data.runs, 'updatedAt'));
      renderInbox();
      renderEvents(newest(data.events, 'receivedAt'));
      scopeLabel.textContent = data.scope?.label ?? '';
      const missing = data.scope?.kind === 'session' && !data.scope.conversationId ? '当前没有会话'
        : data.scope?.kind === 'project' && !data.scope.projectId ? '当前会话或工作区未关联项目' : null;
      overviewStatus.textContent = missing ?? `数据更新于 ${stamp(data.asOf)}`;
    } catch (error) {
      if (!visible()) return;
      current = null;
      board.replaceChildren();
      inbox.replaceChildren();
      events.replaceChildren();
      overviewStatus.textContent = `中台数据读取失败 · ${error.message}`;
    } finally {
      if (latest === request) refreshButton.disabled = false;
    }
  }

  document.addEventListener('click', event => {
    if (!view.hidden && event.target.closest?.('[data-group-key]') && queryForScope() !== activeQuery) void refresh();
  });
  document.addEventListener('visibilitychange', syncMission);
  window.addEventListener('pagehide', stopMission);
  window.addEventListener('pageshow', syncMission);
  window.addEventListener('harness:event', ({ detail }) => {
    if (view.hidden || refreshTimer !== undefined) return;
    if (!['automation_changed', 'turn', 'conversation', 'conversation_deleted'].includes(detail?.type)
      && !(detail?.type === 'block' && ['approval', 'subagent'].includes(detail.block?.kind))) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      if (!view.hidden) void refresh();
    }, 160);
  });
})();
