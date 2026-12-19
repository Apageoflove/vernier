/* Local fault replay. The v1 format has no executable actions or free-form text. */
(() => {
  'use strict';
  const H = window.H;
  const MAX_BYTES = 128 * 1024;
  const MAX_EVENTS = 1024;
  const terminal = ['done', 'incomplete', 'error', 'aborted'];
  const fingerprint = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

  /** Only local validation errors can be displayed, never API or parser errors. */
  class Invalid extends Error {}
  function check(condition, reason = '记录结构或策略不匹配。') {
    if (!condition) throw new Invalid(reason);
  }

  /** Rebuild both the wire schema and the state projection from closed vocabularies. */
  function project(saved, exportBuild, rows) {
    check(terminal.includes(saved) && (exportBuild === null || fingerprint(exportBuild)));
    check(Array.isArray(rows) && rows.length > 0 && rows.length <= MAX_EVENTS);
    const seen = new Set();
    let manual = false, runBuild = null, started = false, replayed = null, policy = null, receipts = 0;
    const events = rows.map((row, i) => {
      const ref = 'e' + (i + 1);
      const { parent, type, status } = row;
      check(row.ref === ref && (parent === null || parent === 'missing' || seen.has(parent)));
      seen.add(ref);
      const base = { ref, parent, type };
      if (type === 'turn') {
        check(!replayed, '结束事件之后出现其他轮次状态，无法确定终态。');
        if (status === 'running') {
          // The engine emits the first running snapshot before launch. Later snapshots are updates.
          check(started || i === 0, '轮次启动顺序与手动启动记录不吻合。');
          started = true;
        } else {
          check(manual && terminal.includes(status));
          replayed = status;
        }
        return { ...base, status };
      }
      if (type === 'manual') {
        check(!manual && (i === 0 || (i === 1 && started)), '轮次启动顺序与手动启动记录不吻合。');
        manual = true;
        if (row.runBuild !== undefined) {
          check(fingerprint(row.runBuild), '运行构建指纹无效。');
          runBuild = row.runBuild;
          return { ...base, runBuild };
        }
        return base;
      }
      check(manual && !replayed);
      if (type === 'tool') {
        check(['running', 'done', 'denied', 'error'].includes(status));
        return { ...base, status, receipt: status === 'running' ? null : ++receipts };
      }
      if (type === 'usage') {
        check(['main', 'child', 'review'].includes(row.stage));
        return { ...base, stage: row.stage, receipt: ++receipts };
      }
      if (type === 'policy') {
        const { mode, complexity, calls, dispatched } = row;
        check(['off', 'shadow', 'auto'].includes(mode) && ['simple', 'complex'].includes(complexity));
        check(Number.isSafeInteger(calls) && calls >= 0 && calls <= MAX_EVENTS && typeof dispatched === 'boolean');
        policy = { mode, complexity, calls, dispatched };
        return { ...base, ...policy };
      }
      check(['delta', 'block', 'omitted'].includes(type));
      return base;
    });
    check(manual, '找不到与本轮吻合的手动启动事件。');
    const missing = [];
    if (!runBuild) missing.push('runBuild');
    if (!exportBuild) missing.push('exportBuild');
    if (!policy) missing.push('policy');
    if (!started) missing.push('start');
    if (!replayed) missing.push('end');
    if (events.some(e => e.parent === 'missing')) missing.push('parent');
    if (events.some(e => e.type === 'omitted')) missing.push('unsupported');
    const body = { version: 1, journalVersion: 0, exportBuild, runBuild, saved, events, missing,
      unrecoverable: ['content', 'toolResults', 'externalEffects'] };
    return { body, receipts, replayed, match: replayed === null ? null : saved === replayed, policy };
  }

  /** SHA-256 detects damage, not authorship. Hash only the canonical v1 fields. */
  async function encode(body) {
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    check(bytes.length <= MAX_BYTES, '故障包超过 128 KiB。');
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const sha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    const text = JSON.stringify({ ...body, sha256 });
    check(text.length <= MAX_BYTES, '故障包超过 128 KiB。'); // Canonical v1 contains only ASCII.
    return text;
  }

  /** Pure offline comparison. Exact serialization also rules out duplicate keys and hidden extras. */
  async function verify(text) {
    check(typeof text === 'string' && text.length <= MAX_BYTES && new TextEncoder().encode(text).length <= MAX_BYTES);
    let raw;
    try { raw = JSON.parse(text); } catch { throw new Invalid('故障包格式错误。'); }
    check(raw?.version === 1 && raw.journalVersion === 0 && fingerprint(raw.sha256));
    const result = project(raw.saved, raw.exportBuild, raw.events);
    check(await encode(result.body) === text.trim());
    return result;
  }

  const uuid = id => typeof id === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id);

  /** Validate the full envelope before selecting the one explicitly addressed turn. */
  function collect(rows, session, turnId) {
    check(Array.isArray(rows));
    check(rows.length <= 50000, '会话账本超过 50000 条。');
    const order = '账本顺序或引用冲突。';
    const refs = new Map(), events = [], absent = new Set();
    let previous = 0;
    for (const row of rows) {
      check(row?.version === 0, '账本版本不兼容。');
      check(row.session_id === session && row.visibility === 'session', '会话或可见范围不匹配。');
      check(Number.isSafeInteger(row.seq) && row.seq > previous, order);
      previous = row.seq; // Other sessions and private events can leave gaps in the global sequence.
      check(uuid(row.event_id) && !refs.has(row.event_id) && !absent.has(row.event_id), order);
      check(row.parent_id === null || (uuid(row.parent_id) && row.parent_id !== row.event_id), order);
      const parent = row.parent_id === null ? null : refs.get(row.parent_id);
      if (parent === undefined) absent.add(row.parent_id);
      const p = row.payload;
      if (p?.turnId !== turnId) {
        refs.set(row.event_id, null);
        continue;
      }
      check(events.length < MAX_EVENTS, '本轮超过 1024 个事件。');
      const ref = 'e' + (events.length + 1);
      refs.set(row.event_id, ref);
      const event = { ref, parent: parent === undefined ? 'missing' : parent };
      switch (row.type) {
        case 'turn': events.push({ ...event, type: 'turn', status: p.status }); break;
        case 'turn_launched':
          check(p.triggerKind === 'manual' && p.runId === undefined, '缺少可信的手动启动记录。');
          events.push({ ...event, type: 'manual', runBuild: p.runBuild }); break;
        case 'expert_routed':
          events.push({ ...event, type: 'policy', mode: p.mode, complexity: p.complexity,
            calls: p.calls, dispatched: p.dispatched }); break;
        case 'usage_step': events.push({ ...event, type: 'usage', stage: p.stage }); break;
        case 'block':
          events.push(p.kind === 'tool' ? { ...event, type: 'tool', status: p.status } : { ...event, type: 'block' });
          break;
        case 'delta': events.push({ ...event, type: 'delta' }); break;
        default: events.push({ ...event, type: 'omitted' });
      }
    }
    check(events.filter(e => e.type === 'manual').length === 1, '找不到唯一吻合的手动启动事件。');
    return events;
  }

  /** Only the desktop's complete startup receipt can identify this exporting build. */
  async function exportBuild() {
    const desktop = window.harnessDesktop;
    if (desktop?.isDesktop !== true) return null;
    try {
      const info = await desktop.buildInfo?.();
      return ['buildId', 'shell', 'backend', 'renderer'].every(key => fingerprint(info?.[key])) ? info.buildId : null;
    } catch { return null; }
  }

  /** All labels are local. Never interpret a journal field or pasted string as markup. */
  function node(tag, text, className) {
    const el = document.createElement(tag);
    if (text) el.textContent = text;
    if (className) el.className = className;
    return el;
  }

  function button(text, action, primary = false) {
    const el = node('button', text, primary ? 'btn sm primary' : 'btn sm');
    el.type = 'button';
    el.addEventListener('click', action);
    return el;
  }

  function area(label) {
    const el = node('textarea', '', 'input mono');
    el.setAttribute('aria-label', label);
    el.spellcheck = false;
    el.autocomplete = 'off';
    el.rows = 5;
    el.cols = 12;
    return el;
  }

  /** Only describe fields reconstructed by project(), even for a correctly rehashed paste. */
  function summary(result) {
    const { body, receipts, replayed, match, policy } = result;
    const statuses = { done: '已完成', incomplete: '未完成', aborted: '已中止', error: '出错', running: '运行中' };
    const missing = { runBuild: '运行构建', exportBuild: '导出构建', policy: '专家策略', start: '开始事件',
      end: '结束事件', parent: '上游事件', unsupported: '部分事件的投影' };
    const verdict = match === null ? '无法核对终态' : match ? '终态一致' : '终态不一致';
    const view = node('div', '', 'turn-why-view');
    view.append(node('strong', verdict + ' · 保存为' + statuses[body.saved] + '，重算' + (statuses[replayed] || '未知')),
      node('p', 'v1 · 账本 v0 · ' + body.events.length + ' 个事件 · ' + receipts + ' 条回执'),
      node('p', '导出构建' + (body.exportBuild ? ' ' + body.exportBuild.slice(0, 8) + '（导出时）' : '缺失') +
        '，运行构建' + (body.runBuild ? ' ' + body.runBuild.slice(0, 8) + '（启动记录）' : '缺失') + '。'));
    if (policy) {
      const mode = { auto: '自动', shadow: '观察', off: '关闭' }[policy.mode];
      view.append(node('p', '专家策略 · ' + mode + ' · ' + (policy.complexity === 'simple' ? '简单' : '复杂') +
        ' · ' + (policy.dispatched ? '已派发' : '未派发') + ' · 调用 ' + policy.calls + ' 次'));
    }
    const gaps = body.missing.filter(key => !['runBuild', 'exportBuild'].includes(key));
    if (gaps.length) view.append(node('p', '缺失或未收录 · ' + gaps.map(key => missing[key]).join('、')));
    const list = node('ul', '', 'modal-list');
    const stages = { main: '主轮', child: '子任务', review: '评审' };
    for (const event of body.events) {
      if (!event.status && !event.receipt) continue;
      const change = event.type === 'usage' ? stages[event.stage] + '用量'
        : (event.type === 'tool' ? '工具' : '轮次') + (event.status === 'denied' ? '已拒绝' : statuses[event.status]);
      list.append(node('li', event.ref + ' · ' + change + (event.receipt ? ' · 回执 ' + event.receipt : '')));
    }
    if (list.childElementCount) {
      // Workbench summary markers load a data URL. This disclosure needs no image source.
      list.hidden = true;
      const toggle = button('状态与回执', () => {
        list.hidden = !list.hidden;
        toggle.setAttribute('aria-expanded', String(!list.hidden));
      });
      toggle.setAttribute('aria-expanded', 'false');
      view.append(toggle, list);
    }
    view.append(node('p', '无法还原正文、工具结果和外部操作。SHA-256 摘要只校验完整性，不是签名。'));
    return view;
  }

  /** Keep the native dialog inside its owning control so removed turns cannot retain a modal. */
  function openDialog(owner, title) {
    const dialog = node('dialog', '', 'modal workspace-dialog');
    dialog.setAttribute('aria-label', title);
    const body = node('div', '', 'modal-body');
    const actions = node('div', '', 'modal-actions');
    actions.append(button('关闭', () => dialog.close()));
    dialog.append(node('h2', title), body, actions);
    owner.append(dialog);
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    dialog.showModal();
    return { dialog, body };
  }

  /** Pasted data stays in this dialog and is discarded after each comparison. */
  function offline(owner) {
    const { dialog, body } = openDialog(owner, '离线回放');
    const input = area('粘贴本机故障包');
    const output = node('div');
    output.setAttribute('role', 'status');
    const compare = button('核对终态', async () => {
      compare.disabled = true;
      const text = input.value;
      input.value = '';
      try {
        const result = await verify(text);
        if (dialog.open) output.replaceChildren(summary(result));
      } catch {
        output.textContent = '无法回放。请检查 v1 格式、顺序、摘要和大小。';
      } finally { compare.disabled = false; }
    }, true);
    body.append(node('p', '粘贴本机导出的 v1 JSON（最多 128 KiB）。仅本地核对，不调用模型或工具。'), input, compare, output);
    input.focus();
  }

  /** Revalidate the active conversation and current saved turn at every asynchronous boundary. */
  function control(turn) {
    const { id, conversationId: session, status } = turn;
    const owner = node('div', '', 'fault-replay');
    const available = () => {
      const state = H.state, conv = state.convs.get(session);
      return owner.isConnected && uuid(id) && typeof session === 'string' && session.length > 0 && session.length <= 256 &&
        state.currentId === session && conv?.id === session && conv.origin === 'user' && conv.archived === false &&
        state.connected === true && terminal.includes(status) &&
        state.turns.includes(turn) && turn.id === id && turn.conversationId === session && turn.status === status;
    };
    async function preview() {
      const { dialog, body } = openDialog(owner, '故障包预览');
      const notice = node('p', '正在读取本轮账本…');
      notice.setAttribute('role', 'status');
      body.append(notice);
      if (!available()) {
        notice.textContent = '仅可预览当前可用手动会话中已结束的轮次。';
        return;
      }
      const conv = H.state.convs.get(session);
      const active = () => dialog.open && available() && H.state.convs.get(session) === conv;
      const close = () => dialog.close();
      window.addEventListener('harness:current-conversation', close);
      dialog.addEventListener('close', () => window.removeEventListener('harness:current-conversation', close), { once: true });
      try {
        const rows = await H.api.replay(session);
        if (!active()) return close();
        const events = collect(rows, session, id);
        const build = await exportBuild();
        if (!active()) return close();
        const result = project(status, build, events);
        const text = await encode(result.body);
        if (!active()) return close();
        const reveal = button('导出 JSON', () => {
          if (!active()) return close();
          const output = area('只读故障包 JSON');
          output.readOnly = true;
          output.value = text;
          reveal.replaceWith(output, button('全选', () => { output.focus(); output.select(); }));
          output.focus();
        }, true);
        body.replaceChildren(node('p', '保留本轮事件顺序、状态、策略摘要和包内回执序号。'),
          node('p', '去除正文、原标识、路径、模型、密钥和时间。仅显示可手动复制的文本。'), summary(result), reveal);
      } catch (error) {
        if (!active()) return close();
        notice.textContent = '无法导出。' + (error instanceof Invalid ? error.message : '账本或本机校验不可用。');
      }
    }
    owner.append(button('预览故障包', preview), ' ', button('离线回放', () => offline(owner)));
    return owner;
  }

  H.faultReplay = Object.freeze({ control, verify });
})();
