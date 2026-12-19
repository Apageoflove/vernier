/* 我的执衡 · 体检: health check cards with status colors, hints and a manual re-run. */
(() => {
  'use strict';
  const H = window.H;
  const h = H.h;
  const LEVEL_TEXT = { ok: '正常', warn: '警告', error: '严重', skip: '跳过' };

  let refreshHealth;
  let lastWarning;
  window.addEventListener('harness:event', ({ detail }) => {
    if (detail?.type === 'disk_space') {
      const badge = document.getElementById('composer-disk-space');
      if (badge) {
        badge.hidden = !detail.payload.level;
        badge.dataset.level = detail.payload.level || '';
        badge.textContent = detail.payload.summary;
      }
      return;
    }
    if (detail?.type !== 'insights_health' || lastWarning === detail.payload?.checkedAt) return;
    lastWarning = detail.payload?.checkedAt;
    H.toast(`环境体检发现问题：${detail.payload?.summary || ''}`, detail.payload?.level === 'error' ? 'error' : 'warning');
    if (H.insights.isActive()) void refreshHealth?.(false);
  });

  H.insights.register({ id: 'health', title: '体检', order: 1, mount(container, api) {
    const status = h('p', { class: 'insights-meta', text: '体检中…' });
    const list = h('div', { class: 'insights-health-list' });
    const again = h('button', { type: 'button', class: 'btn ghost', text: '重新体检', onclick: () => { void refresh(true); } });
    const observer = h('p', {class:'insights-meta',role:'status'});
    container.append(h('div', { class: 'insights-actions' }, again), status, observer, list);
    let request = 0;

    function render(data) {
      status.textContent = `体检时间 ${new Date(data.checkedAt).toLocaleString('zh-CN')} · 用时 ${data.durationMs} ms`;
      list.replaceChildren(...(data.items || []).map(item => h('div', { class: 'insights-card insights-health-item' },
        h('h3', {}, h('span', { class: 'insights-status', 'data-level': item.level, text: LEVEL_TEXT[item.level] || item.level }), ' ', item.title),
        h('p', { class: 'insights-meta', text: item.detail }),
        item.hint ? h('p', { class: 'insights-health-hint', text: `建议：${item.hint}` }) : null)));
    }

    async function refresh(force) {
      const mine = ++request;
      again.disabled = true;
      // Degradation of the optional observer must not block the normal health report.
      if (H.api?.skillSettings) void H.api.skillSettings('insights/observer').then(row => {
        if (mine !== request || !row?.counts) return;
        const n = Object.values(row.counts).reduce((sum,count)=>sum+count,0);
        observer.textContent = '本地观测' + (row.online ? '已连接' : '已断开') + ' · 已接收 ' + n +
          ' 条事件 · 游标 ' + row.cursor + ' · 超出回放范围 ' + row.gaps + ' 次';
      }).catch(()=>{ if(mine===request) observer.textContent='本地观测暂不可用'; });
      try {
        const data = force ? await api.post('run') : await api.get();
        if (mine === request) render(data);
      } catch (error) {
        if (mine === request) status.textContent = `体检失败：${error.message}`;
      } finally {
        if (mine === request) again.disabled = false;
      }
    }

    refreshHealth = refresh;
    void refresh(false);
    return { refresh: () => { void refresh(false); } };
  } });
})();
