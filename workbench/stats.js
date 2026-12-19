/*
 * Composer usage dock for Trutina: one row that reports what a conversation has spent so far.
 *
 * Every figure comes from /api/chat/conversations/:id/usage, which the server derives from the persisted
 * `usage_steps` rows. This file only chooses how those numbers read:
 *   - a token meter (compact counts, billed input = uncached + cache read + cache write),
 *   - a money total that keeps one line per currency and never hides an unpriced step,
 *   - a context meter that shows the used share only when a real window is known.
 * Amounts are formatted with Intl so unknown currencies still render as "CODE amount".
 */
(() => {
  'use strict';
  const H = window.H = window.H || {};

  /* ---------- pure formatting, shared with tests ---------- */
  const compact = new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 1 });
  const moneyFormats = new Map();

  /** Token counts: exact below one thousand, compact above so the dock never wraps on a long session. */
  function formatTokens(n) {
    n = Math.max(0, Math.round(Number(n) || 0));
    return n < 1000 ? String(n) : compact.format(n);
  }
  /** Wall time in the shortest unit that keeps one decimal: 0.8 秒, 45.2 秒, 2 分 42 秒. */
  function formatDuration(ms) {
    if (ms === null || ms === undefined) return '—';
    ms = Math.max(0, Number(ms) || 0);
    if (ms < 60000) return (ms / 1000).toFixed(1) + ' 秒';
    const total = Math.round(ms / 1000);
    return Math.floor(total / 60) + ' 分 ' + (total % 60) + ' 秒';
  }
  /** Throughput: one decimal under ten so a slow stream still moves, whole numbers above. */
  function formatTps(tps) { return tps >= 10 ? String(Math.round(tps)) : tps.toFixed(1); }
  /** First-token latency in seconds, kept short enough for a table cell. */
  function formatLatencySeconds(ms) { const s = ms / 1000; return s < 10 ? s.toFixed(1) : String(Math.round(s)); }

  function moneyFormat(currency, tiny) {
    const key = currency + (tiny ? ':tiny' : '');
    let format = moneyFormats.get(key);
    if (!format) {
      const options = { style: 'currency', currency, currencyDisplay: 'code' };
      // Four decimals are the ledger's own precision; a sub-0.0001 charge keeps its significant digits instead of rounding to zero.
      format = tiny ? new Intl.NumberFormat('zh-CN', { ...options, maximumSignificantDigits: 3 })
        : new Intl.NumberFormat('zh-CN', { ...options, minimumFractionDigits: 4, maximumFractionDigits: 4 });
      moneyFormats.set(key, format);
    }
    return format;
  }
  /** One charge, e.g. "CNY 1.3125", "≈USD 0.0100" for a catalog estimate, "EUR 0.000002" for a dust amount. */
  function formatMoney(cost) {
    const amount = Number(cost.amount);
    if (!Number.isFinite(amount)) return cost.currency + ' —';
    const tiny = amount > 0 && amount < 0.0001;
    let text;
    try { text = moneyFormat(cost.currency, tiny).format(amount); }
    catch { text = cost.currency + ' ' + (tiny ? amount.toPrecision(3) : amount.toFixed(4)); }
    // Intl separates code and amount with a no-break space; a plain space keeps the text copyable and searchable.
    return (cost.estimated ? '≈' : '') + text.replace(/\u00a0/g, ' ');
  }
  /** All charges of a scope joined for one line, with a trailing "+" while some step or turn has no price at all. */
  function formatCosts(scope) {
    const costs = scope.costs ?? [];
    if (!costs.length) return '';
    const incomplete = (scope.unpricedSteps ?? 0) > 0 || (scope.unpricedTurns ?? 0) > 0;
    return (H.formatCharges?.(costs) ?? costs.map(formatMoney).join(' + ')) + (incomplete ? ' +' : '');
  }

  const billedInput = u => u.input + u.cacheRead + u.cacheWrite;
  /** Share of billed input that the provider served from cache, whole percent, null when nothing was billed. */
  function cacheHitPercent(u) { const billed = billedInput(u); return billed > 0 ? Math.round(u.cacheRead / billed * 100) : null; }
  /** The same share at one decimal for the detail line, or a dash when nothing was billed. */
  function sessionHitRate(u) { const billed = billedInput(u); return billed > 0 ? (u.cacheRead / billed * 100).toFixed(1) + '%' : '—'; }
  /** Used share of the context window, capped at 100, null when no real window is known. */
  function contextPercent(ctx) {
    if (!ctx || ctx.usedTokens === null || ctx.usedTokens === undefined || !ctx.contextWindow) return null;
    return Math.min(100, Math.round(ctx.usedTokens / ctx.contextWindow * 100));
  }
  /** Decode throughput of a scope: output tokens over the measured decode span, null when either is missing. */
  function decodeTps(u) { return u.decodeMs > 0 && u.decodeTokens > 0 ? u.decodeTokens / (u.decodeMs / 1000) : null; }

  const STAGE_LABEL = { main: '主轮', child: '子代理', review: '复盘' };

  /** Text of every dock group for one summary; a group with no data is null and stays hidden. */
  function view(summary, live) {
    if (!summary) return null;
    const out = { meter: null, meterTitle: '', tokens: null, money: null, moneyTitle: '', ring: null };
    if (summary.turns > 0 || live) {
      const tps = live && live.tokensPerSecond !== null && live.tokensPerSecond !== undefined ? live.tokensPerSecond : decodeTps(summary);
      out.meter = `${summary.turns} 轮 · ${summary.steps ?? '—'} 步` + (tps !== null ? ` · ${formatTps(tps)} tok/s` : '');
      const title = [`模型 ${formatDuration(summary.llmMs)}`, `工具 ${formatDuration(summary.toolMs)}`];
      if (summary.ttftSteps > 0) title.push(`首 token ${formatDuration(summary.ttftMs / summary.ttftSteps)}`);
      out.meterTitle = title.join(' · ');
    }
    if (summary.turns > 0) {
      const cache = summary.prefixCache;
      const hit = cache ? (cache.hitRate === null ? null : Math.round(cache.hitRate * 100)) : cacheHitPercent(summary);
      const hitLabel = cache ? (cache.hitRate === null ? '未知' : (cache.hitRate * 100).toFixed(1) + '%') : sessionHitRate(summary);
      out.tokens = `${formatTokens(billedInput(summary) + summary.output)} tok` + (hit !== null ? ` · 复用 ${hit}%` : '');
      if (summary.todayTokens != null) out.tokens += ` · 今日 ${formatTokens(summary.todayTokens)}`;
      const amount = formatCosts(summary);
      out.money = `${amount ? amount + ' · ' : ''}${cache ? '前缀复用' : '复用'} ${hitLabel} · 新增输入 ${formatTokens(summary.input)} · 缓存读 ${formatTokens(summary.cacheRead)} · 缓存写 ${formatTokens(summary.cacheWrite)} · 输出 ${formatTokens(summary.output)}`;
      if ((cache?.compactions.length || cache?.unknownCompactions)) {
        const drops = cache.compactions.some(receipt => receipt.outcome !== 'unknown') ? String(cache.observedDrops) : '未知';
        out.money += ` · 压缩后前缀回落 ${drops}`;
        if (cache.unknownCompactions) out.money += `（另有 ${cache.unknownCompactions} 次无法比对）`;
      }
      const lines = (summary.costs || []).map(c => `${formatMoney(c)}${c.estimated ? '（含目录估价）' : ''}`);
      if (summary.unpricedSteps > 0) lines.push(`${summary.unpricedSteps} 步没有价格，未计入合计`);
      if (summary.unpricedTurns) lines.push(`${summary.unpricedTurns} 轮没有价格，未计入合计`);
      for (const stage of summary.stages ?? []) {
        const money = stage.costs.map(formatMoney).join(' + ');
        lines.push(`${STAGE_LABEL[stage.stage] ?? stage.stage}：${formatTokens(stage.tokens)} tok · ${money ? money + (stage.unpriced ? '（部分未计价）' : '') : '暂无价格'}`);
      }
      lines.push(`缓存读 ${formatTokens(summary.cacheRead)} · 缓存写 ${formatTokens(summary.cacheWrite)}`);
      if ((cache?.compactions.length || cache?.unknownCompactions)) lines.push('回落次数只统计压缩前后都有可比请求的压缩。');
      out.moneyTitle = lines.join('\n');
    }
    if (!out.tokens && summary.todayTokens > 0) out.tokens = `今日 ${formatTokens(summary.todayTokens)} tok`;
    const ctx = summary.context;
    if (ctx) {
      const pct = contextPercent(ctx);
      out.ring = {
        pct, known: !!ctx.windowKnown && !!ctx.contextWindow,
        text: pct !== null ? pct + '%' : '—',
        used: ctx.usedTokens, window: ctx.contextWindow,
        parts: ctx.messageTokens === null ? [] : [
          { key: 'system', label: '系统提示词', tokens: ctx.systemTokens || 0 },
          { key: 'tools', label: '工具定义', tokens: ctx.toolsTokens || 0 },
          { key: 'messages', label: '对话内容', tokens: ctx.messageTokens || 0 },
        ],
      };
    }
    return out;
  }
  /** Bar segments: each part's share of the used percentage, zero-width parts dropped. */
  function segments(ring) {
    const total = ring.parts.reduce((sum, part) => sum + part.tokens, 0);
    if (!total || ring.pct === null) return [];
    return ring.parts.filter(part => part.tokens > 0).map(part => ({ key: part.key, width: ring.pct * part.tokens / total }));
  }
  function turnSpeed(t) {
    const bits = [];
    if (t.ttftSteps > 0) bits.push(`首 token ${formatLatencySeconds(t.ttftMs / t.ttftSteps)} 秒`);
    const tps = decodeTps(t);
    if (tps !== null) bits.push(`${formatTps(tps)} tok/s`);
    return bits.join(' · ');
  }
  H.statsLogic = { formatTokens, formatDuration, formatTps, formatLatencySeconds, formatMoney, formatCosts, billedInput, decodeTps,
    cacheHitPercent, sessionHitRate, contextPercent, view, segments, turnSpeed };

  if (typeof document === 'undefined') return;

  /* ---------- DOM ---------- */
  const SVG = 'http://www.w3.org/2000/svg';
  function svgIcon(paths) {
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('class', 'stats-ic'); svg.setAttribute('aria-hidden', 'true');
    for (const d of paths) { const path = document.createElementNS(SVG, 'path'); path.setAttribute('d', d); svg.append(path); }
    return svg;
  }
  const PULSE = ['M3 12h4l2.2-5 3.6 10 2.4-6 1.6 1H21'];
  const STACK = ['M5 7h14M5 12h14M5 17h9'];
  const R = 5.5, C = 2 * Math.PI * R;

  const st = { id: null, summary: null, live: null, lastTps: null, seq: 0, dock: null, els: null, pop: null, dialog: null, refetch: 0 };

  function el(tag, props, ...kids) { return H.h(tag, props, ...kids); }
  function mount() {
    if (st.dock) return true;
    const wrap = document.getElementById('chat-status');
    if (!wrap || !H.h) return false;
    const ringFg = document.createElementNS(SVG, 'circle');
    const ringBg = document.createElementNS(SVG, 'circle');
    const ring = document.createElementNS(SVG, 'svg');
    ring.setAttribute('viewBox', '0 0 14 14'); ring.setAttribute('class', 'stats-ring'); ring.setAttribute('aria-hidden', 'true');
    for (const c of [ringBg, ringFg]) { c.setAttribute('cx', '7'); c.setAttribute('cy', '7'); c.setAttribute('r', String(R)); }
    ringBg.setAttribute('class', 'stats-ring-bg'); ringFg.setAttribute('class', 'stats-ring-fg');
    ringFg.setAttribute('transform', 'rotate(-90 7 7)');
    ring.append(ringBg, ringFg);
    const els = {
      meter: el('span', { class: 'stats-pill stats-counts' }),
      bill: el('button', { type: 'button', class: 'stats-btn stats-cost-entry', 'aria-label': '账单', 'aria-haspopup': 'dialog', onclick: openDialog },
        svgIcon(['M5 3h14v18l-3-2-4 2-4-2-3 2zM9 8h6M9 12h6M9 16h3'])),
      tokens: el('span', { class: 'stats-pill stats-tokens' }),
      ringBtn: el('button', { type: 'button', class: 'stats-pill stats-ctx', 'aria-haspopup': 'dialog', 'aria-expanded': 'false', onclick: toggleRing }),
      ringText: el('span', { class: 'stats-ctx-text' }),
      ringFg,
    };
    els.meterText = el('span', { class: 'stats-text' });
    els.meter.append(svgIcon(PULSE), els.meterText);
    els.tokensText = el('span', { class: 'stats-text' });
    els.tokens.append(svgIcon(STACK), els.tokensText);
    els.ringBtn.append(ring, els.ringText);
    st.dock = el('div', { class: 'stats-dock', role: 'status', 'aria-label': '用量与费用', hidden: true },
      el('div', { class: 'stats-left' }, els.meter, els.tokens, els.bill), els.ringBtn);
    st.els = els;
    wrap.append(st.dock);
    return true;
  }

  const dockNumber = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

  function render() {
    if (!mount()) return;
    const v = view(st.summary, st.live || (st.lastTps !== null ? { tokensPerSecond: st.lastTps } : null));
    const e = st.els;
    st.dock.hidden = !v || (!v.meter && !v.tokens && !v.ring);
    if (!v) return;
    e.meter.hidden = !v.meter;
    if (v.meter) {
      e.meterText.textContent = dockNumber.format(st.summary.turns);
      e.meter.title = [v.meter, v.meterTitle].join('\n');
      e.meter.setAttribute('aria-label', e.meter.title);
    }
    e.bill.hidden = !v.money;
    e.bill.title = ['会话账单', v.money, v.moneyTitle].filter(Boolean).join('\n');
    e.tokens.hidden = !v.tokens;
    if (v.tokens) {
      const total = st.summary.turns ? billedInput(st.summary) + st.summary.output : st.summary.todayTokens;
      e.tokensText.textContent = dockNumber.format(total);
      e.tokens.title = v.tokens;
      e.tokens.setAttribute('aria-label', v.tokens);
    }
    e.ringBtn.hidden = !v.ring;
    if (v.ring) {
      const r = v.ring;
      e.ringText.textContent = r.text;
      e.ringFg.setAttribute('stroke-dasharray', `${(C * (r.pct || 0) / 100).toFixed(2)} ${C.toFixed(2)}`);
      e.ringBtn.classList.toggle('unknown', !r.known);
      e.ringBtn.classList.toggle('warn', (r.pct || 0) >= 80);
      const label = r.known ? `上下文占用 ${r.text}` : '上下文占用：窗口未知';
      e.ringBtn.title = label;
      e.ringBtn.setAttribute('aria-label', label);
      e.ringBtn.setAttribute('aria-expanded', String(Boolean(st.pop)));
      if (st.pop) fillRingPanel(st.pop, r);
    }
    decorateTurns();
    st.dialog?.refresh(st.summary, v.money);
  }

  /* Finished turns carry the same ledger figures the bill dialog shows, so the two can never disagree. */
  function decorateTurns() {
    const turns = st.summary?.byTurn || [];
    for (const t of turns) {
      const meta = document.querySelector(`.turn[data-turn-id="${CSS.escape(t.turnId)}"] .turn-foot .foot-meta`);
      if (!meta) continue;
      for (const [name, label] of [['foot-cost', formatCosts(t)], ['foot-speed', turnSpeed(t)]]) {
        let span = meta.querySelector(`.${name}`);
        if (!label) { span?.remove(); continue; }
        if (!span) { span = el('span', { class: name }); meta.append(span); }
        if (span.textContent !== label) span.textContent = label;
      }
    }
  }

  /* ---------- context panel ---------- */
  function fillRingPanel(pop, r) {
    const head = r.known
      ? [el('span', { class: 'stats-pop-title', text: `上下文占用 ${r.text}` }), el('span', { class: 'stats-pop-sub', text: `约 ${formatTokens(r.used || 0)} / ${formatTokens(r.window)}` })]
      : [el('span', { class: 'stats-pop-title', text: '窗口未知' }), el('span', { class: 'stats-pop-sub', text: r.used !== null && r.used !== undefined ? `约 ${formatTokens(r.used)}` : '' })];
    // CSP forbids inline styles, so the segmented bar is an SVG whose rect widths are plain attributes.
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', '0 0 100 4'); svg.setAttribute('preserveAspectRatio', 'none'); svg.setAttribute('class', 'stats-pop-bar'); svg.setAttribute('aria-hidden', 'true');
    let x = 0;
    for (const s of segments(r)) {
      const last = x + s.width >= 100;
      const rect = document.createElementNS(SVG, 'rect');
      rect.setAttribute('x', x.toFixed(2)); rect.setAttribute('y', '0'); rect.setAttribute('height', '4');
      rect.setAttribute('width', Math.max(0, s.width - (last ? 0 : 0.4)).toFixed(2));
      rect.setAttribute('class', 'seg-' + s.key);
      svg.append(rect);
      x += s.width;
    }
    const rows = r.parts.map(p => el('div', { class: 'stats-pop-row' }, el('i', { class: 'dot seg-' + p.key }), el('span', { text: p.label }), el('span', { class: 'stats-pop-num', text: '约 ' + formatTokens(p.tokens) })));
    const kids = [el('div', { class: 'stats-pop-head' }, head), svg, ...rows];
    if (!r.known) kids.push(el('div', { class: 'stats-pop-note', text: '模型目录没有给出上下文窗口，暂时无法计算占用比例' }));
    pop.replaceChildren(...kids);
  }
  function toggleRing() {
    if (st.pop) { closeRing(); return; }
    const v = view(st.summary, null);
    if (!v || !v.ring) return;
    const pop = el('div', { class: 'stats-pop', role: 'dialog', 'aria-label': '上下文占用明细' });
    fillRingPanel(pop, v.ring);
    document.body.append(pop);
    H.place(pop, st.els.ringBtn, { side: 'top', align: 'end', gap: 6 });
    st.pop = pop;
    const removeLayer = H.pushLayer(closeRing);
    const outside = e => { if (!pop.contains(e.target) && !st.els.ringBtn.contains(e.target)) closeRing(); };
    document.addEventListener('pointerdown', outside, true);
    st.closeRing = () => {
      removeLayer(); document.removeEventListener('pointerdown', outside, true); pop.remove(); st.pop = null; st.closeRing = null;
      st.els?.ringBtn.setAttribute('aria-expanded', 'false');
    };
    st.els.ringBtn.setAttribute('aria-expanded', 'true');
  }
  function closeRing() { st.closeRing?.(); }

  /* ---------- bill dialog ---------- */
  function openDialog() {
    if (!st.summary || st.dialog) return;
    const dialog = el('dialog', { class: 'stats-dialog', 'aria-labelledby': 'stats-dialog-title' });
    const head = ['轮次', '开始时间', '模型', '步数', '新增输入', '缓存读', '缓存写', '输出', '首 token', '速度', '费用'];
    const row = (cells, cls) => el('tr', { class: cls }, cells.map((c, i) => el('td', { class: i >= 3 ? 'num' : null, text: c })));
    const turnRow = (t, i) => {
      const tps = decodeTps(t);
      const requested = (t.modelIds ?? []).join(', ');
      const answered = (t.observedModels ?? []).map(m => m.modelId + ' → ' + m.responseModel);
      const models = answered.length ? requested + '（实际响应 ' + answered.join(', ') + '）' : requested;
      return row([String(i + 1), H.fmt.time(t.startedAt), models, String(t.steps ?? '—'), formatTokens(t.input), formatTokens(t.cacheRead), formatTokens(t.cacheWrite), formatTokens(t.output),
        t.ttftSteps ? formatLatencySeconds(t.ttftMs / t.ttftSteps) + ' 秒' : '—', tps !== null ? formatTps(tps) + ' tok/s' : '—', formatCosts(t) || '—']);
    };
    const header = el('thead', null, el('tr', null, head.map((c, i) => el('th', { class: i >= 3 ? 'num' : null, scope: 'col', text: c }))));
    const table = el('table', { class: 'stats-table' });
    const summary = el('p', { class: 'stats-dialog-sum' });
    const note = el('p', { class: 'stats-dialog-note' });
    let displayed = null;
    function refresh(s, money) {
      if (s === displayed) return;
      displayed = s;
      const details = view(s, st.live);
      summary.textContent = [details?.meter, details?.meterTitle, details?.tokens, money, details?.moneyTitle]
        .filter(Boolean).join('\n') || '这个对话还没有用量记录';
      const tps = decodeTps(s);
      table.replaceChildren(header,
        el('tbody', null, (s.byTurn || []).map(turnRow)),
        el('tfoot', null, row(['合计', '', '', String(s.steps ?? '—'), formatTokens(s.input), formatTokens(s.cacheRead), formatTokens(s.cacheWrite), formatTokens(s.output),
          s.ttftSteps ? formatLatencySeconds(s.ttftMs / s.ttftSteps) + ' 秒' : '—', tps !== null ? formatTps(tps) + ' tok/s' : '—', formatCosts(s) || '—'], 'total')));
      const notes = [];
      if ((s.costs || []).some(c => c.estimated)) notes.push('带 ≈ 的金额含模型目录估价：估价的缓存读写按输入价计，供应商实报金额保持原样。');
      if (s.unpricedSteps) notes.push(`${s.unpricedSteps} 步没有价格，未计入合计。`);
      if (s.unpricedTurns) notes.push(`${s.unpricedTurns} 轮没有价格，未计入合计。`);
      note.textContent = notes.join(' ');
      note.hidden = !notes.length;
    }
    dialog.append(
      el('header', { class: 'stats-dialog-head' }, el('h2', { id: 'stats-dialog-title', text: '会话账单' }),
        el('button', { type: 'button', class: 'icon-btn', 'aria-label': '关闭账单', onclick: () => dialog.close() }, H.icon('x'))),
      summary, el('div', { class: 'stats-table-wrap' }, table), note);
    dialog.addEventListener('close', () => {
      // The native close event is queued. The user may already be on the
      // context button or back in the editor by the time it arrives.
      const current = st.dialog?.element === dialog;
      const restore = current && (document.activeElement === document.body || dialog.contains(document.activeElement));
      if (current) st.dialog = null;
      dialog.remove();
      if (restore) st.els?.bill.focus({ preventScroll: true });
    });
    dialog.addEventListener('click', e => { if (e.target === dialog) dialog.close(); });
    document.body.append(dialog);
    st.dialog = { element: dialog, refresh };
    refresh(st.summary, view(st.summary, null)?.money);
    dialog.showModal();
  }

  /* ---------- data ---------- */
  async function load(id) {
    const seq = ++st.seq;
    try {
      const summary = await H.api.usage(id);
      if (seq !== st.seq || st.id !== id) return;
      st.summary = summary;
    } catch {
      if (seq !== st.seq || st.id !== id) return;
      st.summary = null;
    }
    render();
  }
  function scheduleLoad() {
    clearTimeout(st.refetch);
    const id = st.id;
    if (id) st.refetch = setTimeout(() => { if (st.id === id) void load(id); }, 400);
  }

  function sync() {
    const id = H.state?.currentId || null;
    if (id !== st.id) {
      st.id = id; st.summary = null; st.live = null; st.lastTps = null; st.seq++;
      closeRing();
      st.dialog?.element.close();
      st.dialog = null;
      if (id) void load(id);
    }
    render();
  }

  window.addEventListener('harness:event', e => {
    const ev = e.detail;
    if (!ev) return;
    if (ev.type === 'usage_step' && ev.conversationId !== st.id && st.summary && ev.summary?.todayTokens != null) {
      st.summary = { ...st.summary, todayTokens: ev.summary.todayTokens };
      render();
    }
    if ((ev.conversationId ?? ev.turn?.conversationId) !== st.id) return;
    if (ev.type === 'usage_live') {
      st.live = { tokensPerSecond: ev.tokensPerSecond, outputTokens: ev.outputTokens, ttftMs: ev.ttftMs };
      if (ev.tokensPerSecond !== null && ev.tokensPerSecond !== undefined) st.lastTps = ev.tokensPerSecond;
      render();
    } else if (ev.type === 'usage_step') {
      st.seq++;
      st.summary = ev.summary;
      const step = ev.step;
      if (step && (step.costSource === 'gateway' || step.stage === 'review' || step.stage === 'child')) {
        document.querySelector(`.turn[data-turn-id="${CSS.escape(step.turnId)}"] .turn-why[open]`)
          ?.dispatchEvent(new Event('pricechange'));
      }
      if (step && step.decodeMs > 0 && step.output > 0) st.lastTps = step.output / (step.decodeMs / 1000);
      st.live = null;
      render();
    } else if (ev.type === 'compaction_end' && ev.payload?.status === 'success') {
      scheduleLoad();
    } else if (ev.type === 'turn' && ev.turn && ev.turn.status !== 'running') {
      // The last live rate belongs to the finished stream; the dock falls back to the decode average of all steps.
      st.live = null;
      st.lastTps = null;
      scheduleLoad();
    }
  });

  H.stats = { sync, render, state: st };
})();
