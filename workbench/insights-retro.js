/* 我的执衡 · 失败复盘: auto-recorded "结论 | 坑 | 下次" entries with edit, delete, promote-to-memory and source conversation jump. */
(() => {
  'use strict';
  const H = window.H;
  const h = H.h;
  const KINDS = { output_limit: '输出截断', turn_error: '轮次出错', check_failure: '检查未通过', review_rejected: '复核拒绝' };
  const FILTERS = [['all', '全部'], ['open', '未处理'], ['promoted', '已转记忆']];

  H.insights.register({ id: 'retro', title: '失败复盘', order: 4, mount(container, api) {
    let filter = 'open';
    let editing = null;
    const status = h('p', { class: 'insights-meta', text: '加载中…' });
    const list = h('div', { class: 'insights-retro-list' });
    const tabs = h('div', { class: 'insights-actions insights-retro-filters', role: 'group', 'aria-label': '筛选' },
      FILTERS.map(([value, label]) => h('button', {
        type: 'button', class: 'btn ghost', text: label, dataset: { filter: value },
        onclick: () => { filter = value; load(); },
      })));
    container.append(h('div', { class: 'insights-actions insights-retro-controls' }, tabs,
      h('button', { type: 'button', class: 'btn ghost', text: '刷新', onclick: () => load() })), status, list);

    function syncTabs() {
      for (const button of tabs.children) button.setAttribute('aria-pressed', String(button.dataset.filter === filter));
    }

    let generation = 0;
    async function load() {
      const request = ++generation;
      syncTabs();
      status.textContent = '加载中…';
      try {
        const data = await api.get('filter=' + filter);
        if (request !== generation) return;
        const patterns = new Map((data.patterns || []).map(p => [p.entryId, p]));
        status.textContent = `共 ${data.counts.total} 条（未处理 ${data.counts.open}，已转记忆 ${data.counts.promoted}），最多保留 500 条。`;
        list.replaceChildren(...(data.entries.length ? data.entries.map(entry => card(entry, patterns.get(entry.id))) :
          [h('p', { class: 'insights-meta', text: filter === 'open' ? '没有未处理的复盘。' : '还没有复盘条目。' })]));
      } catch (error) {
        if (request !== generation) return;
        status.textContent = '加载失败：' + error.message;
      }
    }

    function row(label, text) {
      return h('div', { class: 'insights-retro-row' }, h('span', { class: 'insights-retro-label', text: label }), h('span', { text }));
    }

    function card(entry, pattern) {
      const head = h('div', { class: 'insights-retro-head' },
        h('span', { class: 'insights-status', dataset: { level: entry.promoted ? 'ok' : 'warn' }, text: KINDS[entry.kind] ?? entry.kind }),
        h('span', { class: 'insights-meta', text: `${entry.conversationTitle} · ${H.fmt.rel(entry.at)}前` }),
        entry.edited ? h('span', { class: 'insights-meta', text: '已编辑' }) : null,
        entry.promoted ? h('span', { class: 'insights-meta', text: '已转记忆' }) : null);
      const actions = h('div', { class: 'insights-actions insights-retro-actions' },
        h('button', { type: 'button', class: 'btn ghost', text: '编辑', onclick: () => { editing = entry.id; load(); } }),
        entry.promoted ? null : h('button', { type: 'button', class: 'btn ghost', text: '转记忆提案', onclick: async event => {
          event.target.disabled = true;
          try { await api.post('promote', { id: entry.id }); H.toast('已提交记忆提案，待审批', 'success'); }
          catch (error) { H.toast(error.message, 'error'); }
          load();
        } }),
        h('button', { type: 'button', class: 'btn ghost', text: '删除', onclick: async () => {
          try { await api.post('delete', { id: entry.id }); } catch (error) { H.toast(error.message, 'error'); }
          load();
        } }),
        h('button', { type: 'button', class: 'btn ghost', text: '打开会话', onclick: async () => {
          try {
            H.insights.hide();
            const chat = document.getElementById('chat-view');
            if (chat) chat.hidden = false;
            document.getElementById('chat-tab')?.setAttribute('aria-selected', 'true');
            await H.actions.open(entry.conversationId);
          } catch (error) { H.toast(error.message, 'error'); }
        } }));
      if (editing === entry.id) {
        const fields = [['conclusion', '结论'], ['pit', '坑'], ['next', '下次']].map(([key, label]) => {
          const area = h('textarea', { class: 'insights-retro-edit', rows: 2, 'aria-label': label, text: entry[key] });
          area.value = entry[key];
          return { key, area, node: h('label', { class: 'insights-retro-field' }, h('span', { class: 'insights-retro-label', text: label }), area) };
        });
        return h('div', { class: 'insights-card insights-retro-card' }, head, fields.map(f => f.node),
          h('div', { class: 'insights-actions insights-retro-actions' },
            h('button', { type: 'button', class: 'btn', text: '保存', onclick: async () => {
              const body = { id: entry.id };
              for (const f of fields) body[f.key] = f.area.value;
              try { await api.post('edit', body); editing = null; H.toast('已保存', 'success'); }
              catch (error) { H.toast(error.message, 'error'); }
              load();
            } }),
            h('button', { type: 'button', class: 'btn ghost', text: '取消', onclick: () => { editing = null; load(); } })));
      }
      return h('div', { class: 'insights-card insights-retro-card' }, head,
        row('结论', entry.conclusion), row('坑', entry.pit), row(pattern ? '提案' : '下次', entry.next),
        ...(pattern ? [h('details', { class: 'insights-meta' },
          h('summary', { text: '同一会话已有 ' + pattern.turns.length + ' 轮出现此问题 · 查看提案依据' }),
          h('p', { text: '对照以下轮次复现问题。可编辑后转为待审记忆，未经审核不会生效。' }),
          h('ol', {}, pattern.turns.map(id => h('li', { text: id }))))] : []), actions);
    }

    void load();
    return { refresh: () => load() };
  } });
})();
