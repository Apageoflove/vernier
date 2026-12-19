/* 我的执衡 · 技能使用 */
(() => {
  'use strict';
  const H = window.H;
  const h = H.h;
  const SOURCES = { runtime: '用户', external: '外部', bundled: '内嵌', '已移除': '已移除' };
  const sourceLabel = source => SOURCES[source] ?? source;
  const collator = new Intl.Collator('zh-CN', { numeric: true });
  const COLUMNS = [
    ['name', '名称'], ['source', '来源'], ['period', '时段用量', true], ['calls', '调用', true], ['activations', '激活', true],
    ['lastUsedAt', '最近使用'], ['conversations', '会话数', true], ['usefulness', '有效率', true],
  ];

  function lastUsed(iso) {
    const relative = iso && H.fmt.rel(iso);
    if (!relative) return '—';
    const text = / (分钟|小时|天)$/.test(relative) ? relative + '前' : relative;
    return h('time', { datetime: iso, title: new Date(iso).toLocaleString('zh-CN'), text });
  }

  function tableRegion(labelId) {
    return h('div', { class: 'insights-skills-scroll', role: 'region', 'aria-labelledby': labelId, tabindex: 0 },
      h('table', { class: 'insights-table insights-skills-table', 'aria-labelledby': labelId }));
  }

  H.insights.register({ id: 'skills', title: '技能使用', order: 3, mount(container, api) {
    let data = null;
    let source = '';
    let sortKey = 'period';
    let sortAsc = false;
    let request = 0;
    const status = h('p', { class: 'insights-meta', role: 'status', text: '加载中…' });
    const counts = h('p', { class: 'insights-meta', role: 'status', hidden: true });
    const usedLabel = 'insights-skills-used-title';
    const usedRegion = tableRegion(usedLabel);
    const table = usedRegion.firstElementChild;
    const empty = h('p', { class: 'insights-meta', text: '这个来源下没有使用记录的技能。', hidden: true });
    const tableWrap = h('div', { class: 'insights-card insights-skills-data', hidden: true },
      h('h3', { id: usedLabel, text: '有使用记录的技能' }), usedRegion, empty);
    const mcpWrap = h('div', { class: 'insights-card insights-skills-data', hidden: true });
    const unusedSummary = h('summary');
    const groupList = h('div');
    const unusedWrap = h('details', { class: 'insights-card insights-skills-unused', hidden: true }, unusedSummary,
      h('p', { class: 'insights-meta', text: '全量历史中没有调用或激活记录。可以在设置 → 技能中停用技能，或将用户技能移入回收站。' }), groupList);
    const daysSelect = h('select', { 'aria-label': '时段用量统计窗口', onchange: () => load() },
      [7, 30, 90, 365].map(days => h('option', { value: String(days), selected: days === 30, text: `近 ${days} 天` })));
    const sourceSelect = h('select', { 'aria-label': '按来源筛选', onchange: () => { source = sourceSelect.value; renderSkills(); } },
      h('option', { value: '', text: '全部来源' }),
      Object.entries(SOURCES).map(([value, label]) => h('option', { value, text: label })));
    const controls = h('div', { class: 'insights-actions insights-skills-controls' }, daysSelect, sourceSelect,
      h('button', { type: 'button', class: 'btn ghost', text: '刷新', onclick: () => load() }));
    const guide = h('details', { class: 'insights-card insights-skills-guide' },
      h('summary', { text: '技能如何使用，数据如何统计？' }),
      h('p', { text: '对话可获得启用技能的名称和简述索引，索引会按上下文预算缩减。提交消息时，路由器依据消息、附件路径或名称及触发词匹配技能，把选中技能的 SKILL.md 正文按长度上限注入本轮。也可以在消息开头输入 /skill 技能名来指定。模型还可以用 skill_view 按需读取正文。' }),
      h('p', { text: '在对话中可以查看技能路由提示、查看技能工具记录，以及本轮「为什么这样运行」里的注入记录。设置 → 技能可查看正文，调整触发词、启用状态和自动路由。' }),
      h('p', { text: '调用计入 skill_view 和路由选中的手动指定，激活计入路由选中的自动匹配。所选时段只计算该列的调用与激活次数之和。调用、激活、会话数、有效率和 MCP 汇总均使用全量历史。' }),
      h('p', { text: '有效率基于可判定的 skill_view 工具及轮次状态。工具与轮次均完成计为有效。撤销轮次和符合条件的报错或拒绝计为无效。' }));
    container.append(controls, status, counts, tableWrap, unusedWrap, mcpWrap, guide);

    async function load() {
      const latest = ++request;
      status.hidden = false;
      status.textContent = '加载中…';
      try {
        const result = await api.get('days=' + daysSelect.value);
        if (latest !== request) return;
        data = result;
        renderSkills();
        renderMcp();
        status.textContent = '';
        status.hidden = true;
      } catch (error) {
        if (latest === request) status.textContent = '加载失败：' + error.message;
      }
    }

    function usefulnessText(skill) {
      if (skill.usefulness == null) return '—';
      return `${Math.round(skill.usefulness * 100)}%（${skill.useful}/${skill.useful + skill.useless}）`;
    }

    const header = h('tr');
    for (const [key, label, numeric] of COLUMNS) {
      const arrow = h('span', { class: 'insights-skills-sort-arrow', 'aria-hidden': 'true' });
      const button = h('button', {
        type: 'button', class: 'insights-skills-th', onclick: () => {
          sortAsc = key === sortKey ? !sortAsc : key === 'name' || key === 'source';
          sortKey = key;
          renderTable();
        },
      }, h('span', { text: label }), arrow);
      header.append(h('th', { scope: 'col', class: numeric ? 'num' : null }, button));
    }
    const tbody = h('tbody');
    table.append(h('thead', null, header), tbody);

    function renderTable() {
      const rows = data.skills.filter(skill => !source || skill.source === source);
      const dir = sortAsc ? 1 : -1;
      const value = skill => sortKey === 'source' ? sourceLabel(skill.source) : skill[sortKey];
      rows.sort((a, b) => {
        const va = value(a), vb = value(b);
        const byName = () => collator.compare(a.name, b.name);
        if (va == null || vb == null) return Number(va == null) - Number(vb == null) || byName();
        const order = typeof va === 'string' ? collator.compare(va, vb) : va - vb;
        return order * dir || byName();
      });
      for (const [index, [key]] of COLUMNS.entries()) {
        const th = header.children[index];
        const button = th.firstElementChild;
        const active = key === sortKey;
        if (active) th.setAttribute('aria-sort', sortAsc ? 'ascending' : 'descending');
        else th.removeAttribute('aria-sort');
        if (key === 'period') button.firstElementChild.textContent = `近 ${data.days} 天`;
        button.lastElementChild.textContent = active ? (sortAsc ? '↑' : '↓') : '↕';
      }
      tbody.replaceChildren(...rows.map(skill => h('tr', null,
        h('th', { scope: 'row' }, h('code', { text: skill.name })),
        h('td', { text: sourceLabel(skill.source) }),
        h('td', { class: 'num', text: String(skill.period) }),
        h('td', { class: 'num', text: String(skill.calls) }),
        h('td', { class: 'num', text: String(skill.activations) }),
        h('td', { class: 'insights-skills-last' }, lastUsed(skill.lastUsedAt)),
        h('td', { class: 'num', text: String(skill.conversations) }),
        h('td', { class: 'num', text: usefulnessText(skill) }),
      )));
      tableWrap.hidden = false;
      usedRegion.hidden = rows.length === 0;
      empty.hidden = rows.length > 0;
      return rows.length;
    }

    function renderSkills() {
      if (!data) return;
      const used = renderTable();
      const unused = data.unused.filter(skill => !source || skill.source === source);
      counts.textContent = `${source ? sourceLabel(source) : '全部来源'} · ${used + unused.length} 个技能，${used} 个有使用记录（全量历史）。MCP 调用 ${data.totals.mcpCalls} 次，失败 ${data.totals.mcpFailures} 次。`;
      counts.hidden = false;
      unusedWrap.hidden = unused.length === 0;
      if (!unused.length) return;
      unusedSummary.textContent = `从未使用的技能（${unused.length}）`;
      const groups = new Map();
      for (const skill of unused) {
        if (!groups.has(skill.source)) groups.set(skill.source, []);
        groups.get(skill.source).push(skill.name);
      }
      groupList.replaceChildren(...Array.from(groups, ([src, names]) => h('div', { class: 'insights-skills-unused-group' },
        h('h4', { text: `${sourceLabel(src)}（${names.length}）` }),
        h('ul', null, names.sort(collator.compare).map(name => h('li', null, h('code', { text: name })))))));
    }

    function renderMcp() {
      mcpWrap.hidden = data.mcp.length === 0;
      if (!data.mcp.length) return;
      const labelId = 'insights-skills-mcp-title';
      const region = tableRegion(labelId);
      region.firstElementChild.append(
        h('thead', null, h('tr', null, ['服务', '调用', '失败', '工具数', '最近使用', '用到的工具'].map((label, index) =>
          h('th', { scope: 'col', class: index >= 1 && index <= 3 ? 'num' : null, text: label })))),
        h('tbody', null, data.mcp.map(server => h('tr', null,
          h('th', { scope: 'row' }, h('code', { text: server.server })),
          h('td', { class: 'num', text: String(server.calls) }),
          h('td', { class: 'num', text: String(server.failures) }),
          h('td', { class: 'num', text: String(server.tools.length) }),
          h('td', { class: 'insights-skills-last' }, lastUsed(server.lastUsedAt)),
          h('td', { class: 'insights-meta', text: server.tools.slice(0, 8).join('、') + (server.tools.length > 8 ? '…' : '') }),
        ))));
      mcpWrap.replaceChildren(h('h3', { id: labelId, text: 'MCP / 插件工具（全量历史，按服务汇总）' }), region);
    }

    void load();
    return { refresh: load };
  } });
})();
