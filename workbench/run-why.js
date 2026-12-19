/* Automation run lineage. */
(() => {
  'use strict';
  const H = window.H;
  const h = H.h;
  const metrics = item => [
    item.elapsedMs == null ? null : `${(item.elapsedMs / 1000).toFixed(2)} 秒`,
    item.tokens == null ? null : `${item.tokens.toLocaleString()} token`,
    item.cost == null ? null : `${item.cost.amount} ${item.cost.currency}`,
  ].filter(Boolean).join(' · ');
  const facts = rows => h('dl', { class: 'automation-facts' }, rows.map(([label, value]) => [
    h('dt', { text: label }), h('dd', {}, value ?? '—'),
  ]));

  function render(run) {
    const trigger = run.trigger;
    const evidence = run.evidence;
    const summary = evidence?.schemaVersion === 1 ? H.whySummary(evidence) : null;
    return h('div', { class: 'automation-lineage' },
      facts([
        ['轮次', run.runId],
        ['触发事件', trigger && `${trigger.source} / ${trigger.type} · ${trigger.subject} · ${trigger.id}`],
        ['规则版本', run.rule && `${run.rule.id} · v${run.rule.version} · ${run.rule.hash}`],
        ['派发目标', run.target && `${run.target.project} / ${run.target.role} · ${run.target.tier}`],
        ['动作性质', run.target?.dispatch === 'local.model' ? '本机模型生成 · 逐次审批' : run.target?.dispatch === 'local.record' ? '仅记录 · 不执行技能' : null],
        ['承接会话', run.sessionId],
        ...(summary ? [] : [['启动事件', evidence?.launch?.event?.eventId]]),
        ['规则选定模型', run.route?.modelId],
        ['路由理由', run.route?.reason],
        ['挂起存档', run.checkpointRef],
        ['结果', run.result && [run.result.status, run.result.summary].filter(Boolean).join(' · ')],
        ['累计用量', metrics(run) || null],
      ]),
      summary,
      trigger && h('details', { class: 'automation-raw' },
        h('summary', { text: '触发事件原文（参考资料）' }),
        h('pre', { text: trigger.raw ?? '暂无可读原文' })),
      h('h3', { text: '记忆注入回执' }),
      run.memory.length ? h('ul', {}, run.memory.map(item => h('li', { text: `${item.ref} · ${item.scope}${item.summary ? ` · ${item.summary}` : ''}` }))) : h('p', { class: 'automation-meta', text: '暂无记忆注入回执' }),
      h('h3', { text: '执行时间线' }),
      run.steps.length ? h('ol', {}, run.steps.map(item => h('li', {},
        h('strong', { text: item.label }), h('span', { class: 'automation-meta', text: [item.status, metrics(item)].filter(Boolean).join(' · ') }),
        item.detail && h('p', { text: item.detail })))) : h('p', { class: 'automation-meta', text: '暂无执行记录' }));
  }

  function mount(container, { actions, query } = {}) {
    let request = 0;
    const input = h('input', { type: 'search', required: true, maxlength: 160, autocomplete: 'off', 'aria-label': '轮次编号' });
    const output = h('div', { class: 'automation-why-output', 'aria-live': 'polite', tabindex: '-1' });
    async function show(runId) {
      const id = runId.trim();
      if (!id) return;
      const latest = ++request;
      input.value = id;
      output.textContent = '正在读取溯源…';
      try {
        const run = await H.api.runWhy(id, query?.());
        if (latest === request) {
          output.replaceChildren(render(run));
          const links = actions?.(run);
          if (links) output.prepend(links);
        }
      } catch (error) {
        if (latest === request) output.textContent = error.message;
      }
    }
    container.append(h('form', { class: 'automation-actions', onsubmit: event => {
      event.preventDefault();
      void show(input.value);
    } }, input, h('button', { type: 'submit', class: 'btn', text: '查询轮次' })), output);
    return { show, focus: () => output.focus(), reset() {
      ++request;
      input.value = '';
      output.replaceChildren();
    } };
  }

  H.runWhy = { mount, render, metrics, facts };
})();
