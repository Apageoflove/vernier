/* 我的Trutina: one view hosting the insight sections (health, cost, skills, retros, profile, rules). Sections register via H.insights.register. */
(() => {
  'use strict';
  const H = window.H;
  const h = H.h;
  const registered = [];
  const mounted = new Map();
  let built = false;
  let active = '';

  H.insights = {
    /** section: { id, title, order, mount(container, api) -> { refresh?() } } */
    register(section) { registered.push(section); if (built) build(); },
    show: id => show(id),
    hide: () => hide(),
    isActive: () => document.getElementById('insights-view')?.hidden === false,
  };

  const api = id => ({
    get: (query = '') => H.api.insightsGet(id, query),
    post: (action, body = {}) => H.api.insightsPost(id, action, body),
  });

  let view, nav, body, title;
  function build() {
    view = document.getElementById('insights-view');
    if (!view) return;
    if (!built) {
      title = h('h1', { text: '我的 VERNIER', tabindex: -1 });
      nav = h('nav', { class: 'insights-nav', role: 'tablist', 'aria-label': '我的 VERNIER 分区' });
      body = h('div', { class: 'insights-body' });
      view.append(h('div', { class: 'insights-shell' }, h('header', { class: 'insights-header' }, title), nav, body));
      built = true;
    }
    const sections = [...registered].sort((a, b) => (a.order ?? 99) - (b.order ?? 99));
    nav.replaceChildren(...sections.map(section => h('button', {
      type: 'button', class: 'btn ghost', role: 'tab', id: `insights-tab-${section.id}`,
      'aria-selected': String(section.id === active), 'aria-controls': `insights-panel-${section.id}`,
      text: section.title, onclick: () => select(section.id),
    })));
  }

  function select(id) {
    const section = registered.find(item => item.id === id);
    if (!section) return;
    active = id;
    for (const button of nav.children) button.setAttribute('aria-selected', String(button.id === `insights-tab-${id}`));
    let entry = mounted.get(id);
    if (!entry) {
      const container = h('section', { class: 'insights-panel', id: `insights-panel-${id}`, role: 'tabpanel', 'aria-labelledby': `insights-tab-${id}` });
      body.append(container);
      let handle = {};
      try { handle = section.mount(container, api(id)) || {}; }
      catch (error) { container.replaceChildren(h('p', { class: 'insights-error', text: `分区加载失败：${error.message}` })); }
      entry = { container, handle };
      mounted.set(id, entry);
    } else {
      void entry.handle.refresh?.();
    }
    for (const [key, item] of mounted) item.container.hidden = key !== id;
  }

  function show(id) {
    H.plugins?.hide();
    build();
    if (!view) return;
    const chat = document.getElementById('chat-view');
    const automation = document.getElementById('automation-view');
    if (H.automation?.isActive()) H.automation.showChat();
    H.composer?.dismissPopups?.();
    view.hidden = false;
    if (chat) chat.hidden = true;
    if (automation) automation.hidden = true;
    document.getElementById('chat-tab')?.setAttribute('aria-selected', 'false');
    document.getElementById('btn-insights')?.setAttribute('aria-current', 'page');
    const first = [...registered].sort((a, b) => (a.order ?? 99) - (b.order ?? 99))[0];
    select(id || active || first?.id);
    view.scrollTop = 0;
    title.focus({ preventScroll: true });
  }

  function hide() {
    if (!view || view.hidden) return;
    view.hidden = true;
    document.getElementById('btn-insights')?.removeAttribute('aria-current');
  }

  document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('btn-insights')?.addEventListener('click', () => { show(); H.layout?.closeNarrowLeft?.(); });
    // Any return to the chat (tab, conversation click, new chat) leaves this view.
    for (const id of ['chat-tab', 'automation-tab', 'btn-control-center', 'btn-new']) {
      document.getElementById(id)?.addEventListener('click', () => {
        hide();
        if (id !== 'automation-tab' && id !== 'btn-control-center') {
          const chat = document.getElementById('chat-view');
          if (chat && document.getElementById('automation-view')?.hidden) chat.hidden = false;
          document.getElementById('chat-tab')?.setAttribute('aria-selected', String(!H.automation?.isActive()));
        }
      });
    }
    document.getElementById('conv-list')?.addEventListener('click', event => {
      if (!event.target.closest?.('.conv') || !view || view.hidden) return;
      hide();
      document.getElementById('chat-view').hidden = false;
      document.getElementById('chat-tab')?.setAttribute('aria-selected', 'true');
    });
  });
})();
