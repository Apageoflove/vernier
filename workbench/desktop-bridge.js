/* Desktop shell integration and shared decision notifications. */
(() => {
  'use strict';
  const D = window.harnessDesktop?.isDesktop === true ? window.harnessDesktop : null;
  const H = window.H;
  if (!H) return;

  // Only a receipt for all three live components earns a short fingerprint.
  const badge = D && document.getElementById('build-fingerprint');
  if (badge) {
    void Promise.resolve().then(() => D.buildInfo?.()).catch(() => null).then(info => {
      const parts = [['构建', 'buildId'], ['桌面', 'shell'], ['后端', 'backend'], ['工作台', 'renderer']];
      const ok = parts.every(([, field]) => /^[0-9a-f]{64}$/.test(info?.[field]));
      const details = ok ? parts.map(([label, key]) => label + '  ' + info[key]) : [];
      const intro = ok ? 'VERNIER · 本地构建 · 启动时已核对桌面、后端与工作台。' : '缺少本次启动的完整回执。请从桌面快捷方式重开并检查构建状态。';
      badge.textContent = ok ? info.buildId.slice(0, 8) : '未核验';
      badge.dataset.verified = String(ok);
      badge.title = [intro, ...details].join('\n');
      badge.setAttribute('aria-label', '查看构建详情，' + badge.textContent);
      badge.onclick = () => H.alertList('构建详情', intro, details);
      badge.hidden = false;
    });
  }

  const update = D && document.getElementById('btn-desktop-update');
  if (update) {
    // The shell can apply a staged build; a plain browser can only say whether one exists.
    const canApply = typeof D.applyUpdate === 'function';
    const describe = () => H.api && H.api.updateOffer ? H.api.updateOffer().catch(() => null) : Promise.resolve(null);
    const refresh = async () => {
      const offer = await describe();
      const offered = !!offer && offer.offered === true;
      update.hidden = !(canApply || offered);
      update.title = offered ? `安装新版本 ${offer.releaseId}` : (offer && offer.reason) || '本地更新';
      update.setAttribute('aria-label', update.title);
      update.dataset.offered = offered ? 'true' : 'false';
    };
    void refresh();
    update.onclick = async () => {
      update.disabled = true;
      update.setAttribute('aria-busy', 'true');
      try {
        if (!canApply) { H.toast('检测到新版本，请在桌面应用里点击更新。', 'info'); return; }
        await D.applyUpdate();
      }
      catch (error) { H.toast(error.message.replace(/^.*?更新失败：/, '更新失败：'), 'error'); }
      finally { update.disabled = false; update.removeAttribute('aria-busy'); }
    };
  }

  if (D) window.addEventListener('keydown', event => {
    const reload = event.key === 'F5' || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'r');
    if (!reload) return;
    event.preventDefault();
    H.reload();
  });

  const FRESH_MS = 60000;
  const DECISION_SETTLE_MS = 600;
  const DECISION_TARGET_PREFIX = 'decision:';
  const NOTIFIED_KEY = 'harness:notifiedApprovals';
  // A reload replays recent events; turns that ended before this page loaded were already reported.
  const startedAt = Date.now();
  const seen = new Set();
  const approvals = new Map();
  const decisionStates = new Map();
  const notifiedApprovals = (() => {
    try { const list = JSON.parse(sessionStorage.getItem(NOTIFIED_KEY) || '[]'); return Array.isArray(list) ? list.filter(x => typeof x === 'string') : []; }
    catch { return []; }
  })();
  const rememberNotification = id => {
    if (notifiedApprovals.includes(id)) return false;
    notifiedApprovals.push(id);
    if (notifiedApprovals.length > 500) notifiedApprovals.splice(0, notifiedApprovals.length - 500);
    try { sessionStorage.setItem(NOTIFIED_KEY, JSON.stringify(notifiedApprovals)); } catch { /* storage full or disabled */ }
    return true;
  };

  const conv = id => (H.state && H.state.convs.get(id)) || null;
  const convTitle = id => (conv(id) && conv(id).title) || '新对话';
  const statusEnabled = () => H.state?.settings?.features?.conversationStatus === true;
  const decisionKey = (conversationId, kind, requestId) => JSON.stringify([conversationId, kind, requestId]);
  const requestIdOf = block => block.kind === 'approval' ? block.approvalId : block.questionId;
  const isPending = block => block.kind === 'approval' ? block.decision === 'pending' : block.answer === undefined && block.cancelled !== true;
  const hasDecision = (conversationId, kind, requestId, turnId) => statusEnabled() && conv(conversationId)?.statusView?.decisions
    ?.some(d => d.kind === kind && d.requestId === requestId && d.turnId === turnId);
  const fresh = iso => { const t = Date.parse(iso || ''); return Number.isFinite(t) && Math.abs(Date.now() - t) < FRESH_MS; };
  const once = key => {
    if (seen.has(key)) return false;
    seen.add(key);
    if (seen.size > 2000) seen.delete(seen.values().next().value);
    return true;
  };
  const snippet = turn => {
    const blocks = Array.isArray(turn.blocks) ? turn.blocks : [];
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i];
      if (b && b.kind === 'text' && b.text) return String(b.text).replace(/\s+/g, ' ').trim().slice(0, 120);
    }
    return '';
  };

  function onTurn(turn) {
    if (turn.status !== 'done' && turn.status !== 'error') return;
    // The first stream connection replays buffered events; only recently finished turns are news.
    if (!fresh(turn.endedAt) || Date.parse(turn.endedAt) < startedAt || !once('turn:' + turn.id)) return;
    const ok = turn.status === 'done';
    D.notify({
      title: convTitle(turn.conversationId) + (ok ? ' · 本轮完成' : ' · 本轮出错'),
      body: ok ? snippet(turn) || '回复已生成' : '这一轮没有正常结束，点开查看详情',
      conversationId: turn.conversationId,
    });
  }

  function onApproval(ev) {
    const b = ev.block;
    const prev = approvals.get(b.approvalId);
    approvals.set(b.approvalId, b.decision);
    if (b.decision !== 'pending' || prev !== undefined) return;
    // Wait for the rest of a replay burst: a later event may already show the request as decided.
    setTimeout(() => {
      if (statusEnabled() || approvals.get(b.approvalId) !== 'pending') return;
      const c = conv(ev.conversationId);
      if (c && c.lastStatus !== 'awaiting-approval') return;
      if (notifiedApprovals.includes(decisionKey(ev.conversationId, 'approval', b.approvalId))
        || !once('approval:' + b.approvalId) || !rememberNotification(b.approvalId)) return;
      D.notify({
        title: convTitle(ev.conversationId) + ' · 等待审批',
        body: (b.toolName ? b.toolName + '：' : '') + String(b.summary || '').slice(0, 200),
        conversationId: ev.conversationId,
      });
    }, DECISION_SETTLE_MS);
    if (approvals.size > 500) approvals.delete(approvals.keys().next().value);
  }

  /** Navigate only on a View action and recheck the request after opening another conversation. */
  async function openDecision(conversationId, kind, requestId, turnId) {
    if (!hasDecision(conversationId, kind, requestId, turnId)) return;
    if (H.state.currentId !== conversationId) await H.actions.open(conversationId, { turnId });
    if (H.state.currentId !== conversationId || !hasDecision(conversationId, kind, requestId, turnId)) return;
    const block = H.state.turns.find(t => t.id === turnId)?.blocks
      ?.find(b => b.kind === kind && requestIdOf(b) === requestId);
    if (block && isPending(block)) H.focusTurnBlock(turnId, block.id);
  }

  /** Coalesce decision blocks, then confirm the same request is still actionable in its conversation. */
  function onDecision({ conversationId, turnId, block }) {
    const { kind } = block;
    if (kind !== 'approval' && kind !== 'question') return;
    const approval = kind === 'approval';
    const requestId = requestIdOf(block);
    if (typeof requestId !== 'string' || !requestId || !conversationId || !turnId) return;
    const key = decisionKey(conversationId, kind, requestId);
    const pending = isPending(block);
    if (pending && (!statusEnabled() || decisionStates.has(key))) return;
    decisionStates.set(key, pending ? 'pending' : 'settled');
    if (decisionStates.size > 500) decisionStates.delete(decisionStates.keys().next().value);
    if (!pending) return;

    setTimeout(() => {
      if (decisionStates.get(key) !== 'pending') return;
      decisionStates.delete(key);
      if (!hasDecision(conversationId, kind, requestId, turnId)) return;
      if ((approval && notifiedApprovals.includes(requestId)) || !rememberNotification(key)) return;
      const title = convTitle(conversationId) + (approval ? ' · 等待审批' : ' · 等待回答');
      const body = approval
        ? (block.toolName ? block.toolName + '：' : '') + String(block.summary || '').slice(0, 200)
        : String(block.question || '').slice(0, 200);
      if (D) {
        // The native click channel round-trips one string and clips it to 200 characters.
        const target = DECISION_TARGET_PREFIX + JSON.stringify([conversationId, kind, requestId, turnId]);
        D.notify({ title, body, conversationId: typeof H.focusTurnBlock === 'function' && target.length <= 200 ? target : conversationId });
        return;
      }
      H.toast(title + (body ? '：' + body : ''), approval ? 'warning' : 'info', {
        ms: 6500, action: { label: '查看', run: () => void openDecision(conversationId, kind, requestId, turnId) },
      });
    }, DECISION_SETTLE_MS);
  }

  window.addEventListener('harness:event', e => {
    const ev = e.detail;
    if (!ev || typeof ev !== 'object') return;
    if (D && ev.type === 'turn' && ev.turn && !statusEnabled()) onTurn(ev.turn);
    else if (ev.type === 'block' && ev.block) {
      onDecision(ev);
      if (D && !statusEnabled() && ev.block.kind === 'approval' && ev.block.approvalId) onApproval(ev);
    }
  });

  D?.onOpenConversation(id => {
    if (typeof id !== 'string' || !id || !H.actions) return;
    if (H.state.convs.has(id)) { void H.actions.open(id); return; }
    if (id.startsWith(DECISION_TARGET_PREFIX)) {
      let target;
      try { target = JSON.parse(id.slice(DECISION_TARGET_PREFIX.length)); } catch { return; }
      if (Array.isArray(target) && target.length === 4 && target.every(value => typeof value === 'string')) void openDecision(...target);
    }
  });
  if (typeof D?.onNewConversation === 'function') D.onNewConversation(() => H.actions && H.actions.newChat());
})();
