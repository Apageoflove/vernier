/* 调研验收: the normal product route for a persisted research run.
   Shows the current version, the owner of every task, what was delivered versus what the host verified,
   and the one next acceptance item. Reachable from the conversation without an in-turn notice block. */
(() => {
  'use strict';
  const H = window.H, h = H.h;

  const STATUS = { research: '调研中', awaiting_approval: '等待审核', approved: '已批准', rejected: '已拒绝',
    executing: '执行中', blocked: '已阻塞', completed: '已完成', cancelled: '已取消' };
  const ITEM = { waiting: '等待依赖', running: '执行中', passed: '通过', failed: '失败', uncertain: '结果待确认', cancelled: '已取消' };
  const VERIFIED = { none: '未验证', passed: '已验证通过', failed: '验证未通过', cancelled: '已取消', unconfirmed: '结果待确认' };
  const MODE = { read: '只读', write: '写入', verify: '独立验收' };
  const ACTIONS = [['approve', '批准此版本'], ['revise', '要求修改'], ['reject', '拒绝'], ['cancel', '取消本次调研']];
  const label = (map, key) => map[key] || key || '—';

  const list = (values, empty = '无') => values && values.length ? values.join('；') : empty;

  function candidateRow(candidate) {
    const trial = candidate.trial;
    return h('li', { class: 'research-candidate', dataset: { candidate: candidate.id } },
      h('p', { class: 'research-line' }, h('strong', { text: candidate.title }),
        candidate.recommended ? h('span', { class: 'research-tag ok', text: '已推荐' }) : null,
        h('span', { class: 'research-tag', text: trial ? `试跑 ${trial.status} · ${trial.isolation}` : '未试跑' })),
      h('p', { class: 'research-note', text: `${candidate.rationale}（代价：${candidate.tradeoff}）` }),
      candidate.evidence.length ? h('ul', { class: 'research-evidence' }, candidate.evidence.map(item =>
        h('li', { text: `${item.kind} | ${item.observedAt} | ${item.source} | ${item.finding}` }))) : null,
      trial ? h('p', { class: 'research-note', text: `试跑 ${trial.version}：${trial.result}（未覆盖：${trial.gaps}）` }) : null);
  }

  function itemRow(item, next) {
    const receipt = item.receipt;
    return h('li', { class: 'research-item' + (next ? ' next' : '') + (item.verified === 'passed' ? ' passed' : ''), dataset: { task: item.taskId } },
      h('p', { class: 'research-line' }, h('strong', { text: item.taskId }),
        h('span', { class: 'research-tag', text: `${item.role} · ${item.roleSource}` }),
        h('span', { class: 'research-tag', text: MODE[item.mode] || item.mode }),
        h('span', { class: 'research-tag ' + (item.verified === 'passed' ? 'ok' : item.verified === 'failed' ? 'bad' : item.verified === 'unconfirmed' ? 'warn' : ''),
          text: `${ITEM[item.status] || item.status} · ${VERIFIED[item.verified] || item.verified}` })),
      h('p', { class: 'research-note', text: `目标：${item.goal}` }),
      h('p', { class: 'research-note', text: `验收：${item.acceptance}` }),
      h('p', { class: 'research-note', text: `绑定版本：${item.bound ? `第 ${item.bound.version} 版 · ${item.bound.digest.slice(0, 12)}` : '无（未授权或版本已变更）'}`
        + ` · 可写范围：${item.writeDomain ? list(item.writeDomain) : item.mode === 'write' ? '整个获批方案范围' : '不写文件'}` }),
      h('p', { class: 'research-note', text: `已交付：${item.delivered === 'reported' ? '任务已报告结果' : '尚未报告'} · 宿主验证：${VERIFIED[item.verified] || item.verified}` }),
      item.dependsOn.length ? h('p', { class: 'research-note', text: `依赖：${item.dependsOn.map(d => `${d.taskId}（${VERIFIED[d.verified] || d.verified}）`).join('、')}` }) : null,
      receipt ? h('div', { class: 'research-receipt' },
        h('p', { class: 'research-note', text: `回执：${receipt.conclusion}` }),
        h('p', { class: 'research-note', text: `产物：${list(receipt.artifacts)}` }),
        h('p', { class: 'research-note', text: `证据：${list(receipt.evidence)}` }),
        h('p', { class: 'research-note' + (receipt.gaps.length ? ' bad' : ''), text: `未解决项：${list(receipt.gaps)}` })) : null,
      item.awaitingApproval.length ? h('p', { class: 'research-note warn', text: `待确认：${list(item.awaitingApproval)}` }) : null,
      item.next ? h('p', { class: 'research-next', text: `下一步：${item.next}` }) : null);
  }

  function actions(view, run) {
    const box = h('div', { class: 'approval-actions' });
    const desktop = window.harnessDesktop;
    for (const [action, text] of ACTIONS) {
      if (!run.operatorActions.includes(action)) continue;
      const button = h('button', { type: 'button', class: 'btn sm', text, disabled: !desktop?.confirmResearch,
        title: desktop?.confirmResearch ? '' : '请在 Trutina 桌面窗口确认' });
      button.onclick = async () => {
        for (const sibling of box.children) sibling.disabled = true;
        try {
          const digest = action === 'cancel' ? '' : run.plan.digest;
          const proof = await desktop.confirmResearch({ sessionId: view.conversationId, runId: run.runId, action, digest });
          if (!proof) return;
          await H.api.researchDecide(view.conversationId, run.runId, action, digest, proof);
          await view.load();
        } catch (error) { H.toast(error.message, 'error'); }
        finally { for (const sibling of box.children) sibling.disabled = false; }
      };
      box.append(button);
    }
    if (run.operatorActions.includes('dispatch')) {
      const button = h('button', { type: 'button', class: 'btn sm primary', text: run.counts.unconfirmed ? '按原回执对账' : '由宿主派发已批准版本' });
      button.onclick = async () => {
        button.disabled = true;
        try { await H.api.researchAdvance(view.conversationId, run.runId, run.plan.digest); await view.load(); }
        catch (error) { H.toast(error.message, 'error'); await view.load(); }
      };
      box.append(button);
    }
    return box;
  }

  function body(view, run) {
    const counts = run.counts;
    return h('div', { class: 'research-run' },
      h('p', { class: 'research-line' }, h('strong', { text: STATUS[run.status] || run.status }),
        h('span', { class: 'research-tag', text: `共 ${counts.total} 项 · 通过 ${counts.passed} · 失败 ${counts.failed} · 待确认 ${counts.unconfirmed} · 执行中 ${counts.active} · 未开始 ${counts.pending}` })),
      h('p', { class: 'research-question', text: run.question }),
      h('p', { class: 'research-note', text: `对照条件：输入 ${run.comparison.input} · 预算 ${run.comparison.budget} · 验收 ${run.comparison.acceptance}` }),
      run.candidates.length ? h('ul', { class: 'research-candidates' }, run.candidates.map(candidateRow)) : null,
      run.plan ? h('div', { class: 'research-plan' },
        h('p', { class: 'research-line' }, h('strong', { text: `plan.md · 第 ${run.plan.version} 版` }),
          h('span', { class: 'research-tag', text: `推荐 ${run.plan.recommendation}` }),
          h('span', { class: 'research-tag ' + (run.plan.decision?.action === 'approve' ? 'ok' : run.plan.decision ? 'bad' : 'warn'),
            text: run.plan.decision ? `${run.plan.decision.action} · ${run.plan.decision.operatorId}` : '尚无审批记录' })),
        h('p', { class: 'research-note mono', text: run.plan.digest }),
        h('p', { class: 'research-note', text: `获批可写范围：${run.plan.writePaths ? list(run.plan.writePaths) : '没有批准写入路径'}` })) : null,
      run.items.length ? h('ul', { class: 'research-items' }, run.items.map(item => itemRow(item, item.taskId === run.nextItemId))) : null,
      run.superseded.length ? h('p', { class: 'research-note warn', text: `已被新版本取代的执行：${run.superseded.map(s => `${s.taskId}（第 ${s.planVersion} 版 · ${VERIFIED[s.verified] || s.verified}）`).join('、')}` }) : null,
      actions(view, run));
  }

  function createView(container, conversationId) {
    const view = { conversationId, runId: null };
    const select = h('select', { class: 'chip', 'aria-label': '选择调研运行' });
    const refresh = h('button', { type: 'button', class: 'btn sm', text: '刷新' });
    const content = h('div', { class: 'research-content' });
    let load = 0;

    view.load = async () => {
      const ticket = ++load;
      try {
        const runs = await H.api.researchRuns(conversationId);
        if (ticket !== load) return;
        if (!runs.length) { content.replaceChildren(h('p', { class: 'pane-empty', text: '本会话还没有调研记录。' })); select.replaceChildren(); return; }
        if (!runs.some(run => run.runId === view.runId)) view.runId = runs[0].runId;
        select.replaceChildren(...runs.map(run => h('option', { value: run.runId, selected: run.runId === view.runId,
          text: `${STATUS[run.status] || run.status} · ${run.runId} · ${run.question.slice(0, 24)}` })));
        const run = await H.api.researchAcceptance(conversationId, view.runId);
        if (ticket !== load) return;
        content.replaceChildren(body(view, run));
      } catch (error) { if (ticket === load) content.replaceChildren(h('p', { class: 'pane-empty', role: 'status', text: error.message })); }
    };
    select.onchange = () => { view.runId = select.value; void view.load(); };
    refresh.onclick = () => void view.load();
    container.replaceChildren(h('div', { class: 'research-view' }, h('div', { class: 'research-toolbar' }, select, refresh), content));
    return view;
  }

  H.research = {
    STATUS, ITEM, VERIFIED, MODE,
    /** Render one acceptance projection into a container (also used by tests without the right panel). */
    render(container, conversationId, run) { container.replaceChildren(body({ conversationId, load: async () => {} }, run)); },
    createView,
  };
})();
