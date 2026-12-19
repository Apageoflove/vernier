/* 我的执衡 · 成本日报: daily token/cost table by model or project with summary cards. */
(() => {
  'use strict';
  const H = window.H;
  const h = H.h;

  const fmtInt = n => (n ?? 0).toLocaleString('zh-CN');
  const fmtCost = costs => costs.length
    ? costs.map(c => `${c.amount.toFixed(c.amount >= 1 ? 2 : 4)} ${c.currency}${c.estimated ? '（估算）' : ''}`).join(' + ')
    : '—';
  const unpriced = (steps, turns) => [steps ? `${fmtInt(steps)} 次请求` : '', turns ? `${fmtInt(turns)} 个历史轮次` : ''].filter(Boolean).join('、');
  const pct = rate => rate === null || rate === undefined ? '—' : `${(rate * 100).toFixed(1)}%`;

  H.insights.register({ id: 'cost', title: '成本日报', order: 2, mount(container, api) {
    const state = { group: 'model', days: 14, currency: 'USD' };
    const status = h('p', { class: 'insights-meta', text: '加载中…' });
    const cards = h('div', { class: 'insights-cost-cards' });
    const tableWrap = h('div', {});
    const groupSelect = h('select', { class: 'input', 'aria-label': '汇总维度', onchange: () => { state.group = groupSelect.value; void refresh(); } },
      h('option', { value: 'model', text: '按模型' }), h('option', { value: 'project', text: '按项目' }));
    const daysSelect = h('select', { class: 'input', 'aria-label': '统计天数', onchange: () => { state.days = Number(daysSelect.value); void refresh(); } },
      h('option', { value: '7', text: '近 7 天' }), h('option', { value: '14', text: '近 14 天', selected: true }), h('option', { value: '30', text: '近 30 天' }));
    const currencySelect = h('select', { class: 'input', 'aria-label': '显示币种', onchange: () => { state.currency = currencySelect.value; void refresh(); } },
      h('option', { value: 'USD', text: '美元 (USD)' }), h('option', { value: 'CNY', text: '人民币 (CNY)' }));
    const exchange = h('p', { class: 'insights-meta', hidden: true });
    container.append(h('div', { class: 'insights-actions' }, groupSelect, daysSelect, currencySelect,
      h('button', { type: 'button', class: 'btn ghost', text: '刷新', onclick: () => { void refresh(); } })), status, exchange, cards, tableWrap);
    let request = 0;

    const isToday = date => {
      const now = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
      return date === now;
    };
    const totalOf = rows => rows.reduce((acc, r) => {
      acc.input += r.input; acc.output += r.output; acc.cacheRead += r.cacheRead; acc.cacheWrite += r.cacheWrite; acc.unpricedSteps += r.unpricedSteps; acc.unpricedTurns += r.unpricedTurns;
      for (const c of r.costs) { const k = c.currency + (c.estimated ? ':e' : ''); acc.costs.set(k, { ...c, amount: (acc.costs.get(k)?.amount || 0) + c.amount }); }
      return acc;
    }, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, unpricedSteps: 0, unpricedTurns: 0, costs: new Map() });
    const hitRate = t => { const billed = t.input + t.cacheRead + t.cacheWrite; return billed > 0 ? t.cacheRead / billed : null; };

    function convert(costs, rate) {
      if (!rate) return costs;
      const totals = new Map();
      for (const cost of costs) {
        const currency = ['USD', 'CNY'].includes(cost.currency) ? state.currency : cost.currency;
        let amount = cost.amount;
        if (currency !== cost.currency) amount *= currency === 'CNY' ? rate.cnyPerUsd : 1 / rate.cnyPerUsd;
        const key = `${currency}:${cost.estimated}`;
        totals.set(key, { ...cost, currency, amount: (totals.get(key)?.amount ?? 0) + amount });
      }
      return [...totals.values()];
    }

    function render(data) {
      status.textContent = `统计 ${data.days} 天 · 本地时区 ${data.timeZone} · 生成于 ${new Date(data.generatedAt).toLocaleString('zh-CN')}`;
      const rate = data.exchangeRate;
      const rows = (data.rows ?? []).map(row => ({ ...row, costs: convert(row.costs, rate) }));
      const otherCurrency = rows.some(r => r.costs.some(c => c.currency !== state.currency));
      exchange.hidden = !rate && !otherCurrency;
      const rateText = rate ? `1 USD = ${rate.cnyPerUsd} CNY，${rate.source === 'fallback' ? '固定回退汇率' : `${rate.date} Frankfurter 参考汇率`}，适用于当前统计区间。` : '';
      exchange.textContent = rateText + (otherCurrency ? '其他币种保留原币种。' : '');
      const todayRows = rows.filter(r => isToday(r.date));
      const weekDays = new Set(Array.from({ length: 7 }, (_, i) => new Date(Date.now() + 8 * 3600e3 - i * 86400e3).toISOString().slice(0, 10)));
      const weekRows = rows.filter(r => weekDays.has(r.date));
      const today = totalOf(todayRows), week = totalOf(weekRows), all = totalOf(rows);
      const card = (title, t) => h('div', { class: 'insights-card insights-cost-card' },
        h('h3', { text: title }),
        h('p', { class: 'insights-cost-big', text: fmtCost([...t.costs.values()]) }),
        h('p', { class: 'insights-meta', text: `${fmtInt(t.input + t.cacheRead + t.cacheWrite + t.output)} token · 命中率 ${pct(hitRate(t))}` }),
        (t.unpricedSteps + t.unpricedTurns) ? h('p', { class: 'insights-meta', text: `未定价 ${unpriced(t.unpricedSteps, t.unpricedTurns)}` }) : null);
      cards.replaceChildren(card('今日', today), card('近 7 天', week), card(`近 ${data.days} 天合计`, all));
      if (!rows.length) { tableWrap.replaceChildren(h('p', { class: 'insights-meta', text: '这段时间没有用量记录。' })); return; }
      const head = ['日期', state.group === 'model' ? '模型' : '项目', '输入', '输出', '缓存读', '缓存写', '命中率', '费用', '轮次', '未定价'];
      tableWrap.replaceChildren(h('table', { class: 'insights-table' },
        h('thead', {}, h('tr', {}, head.map((name, i) => h('th', { class: i >= 2 ? 'num' : '', text: name })))),
        h('tbody', {}, rows.map(r => h('tr', {},
          h('td', { text: r.date }), h('td', { text: r.key }),
          h('td', { class: 'num', text: fmtInt(r.input) }), h('td', { class: 'num', text: fmtInt(r.output) }),
          h('td', { class: 'num', text: fmtInt(r.cacheRead) }), h('td', { class: 'num', text: fmtInt(r.cacheWrite) }),
          h('td', { class: 'num', text: pct(r.cacheHitRate) }),
          h('td', { class: 'num', text: fmtCost(r.costs) }),
          h('td', { class: 'num', text: fmtInt(r.turns) }),
          h('td', { class: 'num', text: (r.unpricedSteps + r.unpricedTurns) ? unpriced(r.unpricedSteps, r.unpricedTurns) : '—' }))))));
    }

    async function refresh() {
      const mine = ++request;
      status.textContent = '正在刷新成本…';
      try {
        const data = await api.get(`days=${state.days}&group=${state.group}&currency=${state.currency}`);
        if (mine === request) render(data);
      } catch (error) {
        if (mine === request) status.textContent = `成本日报读取失败：${error.message}`;
      }
    }

    void refresh();
    return { refresh: () => { void refresh(); } };
  } });
})();
