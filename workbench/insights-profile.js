/* 我的Trutina · 关于我 */
(() => {
  'use strict';
  const H = window.H;
  const h = H.h;
  H.insights.register({ id: 'profile', title: '关于我', order: 5, mount(container, api) {
    const status = h('p', { role: 'status' });
    const external = h('div');
    const button = (text, onclick) => h('button', { type: 'button', class: 'btn ghost', text, onclick });
    let busy = false;
    let revision = 0;

    async function run(action, body, onSaved) {
      if (busy) return;
      busy = true;
      try {
        const result = await api.post(action, body);
        onSaved?.();
        await refresh();
        if (action === 'import') status.textContent = result.results.map(item => item.message || item.status).filter(Boolean).join('；');
      } catch (error) { status.textContent = error.message; }
      finally { busy = false; }
    }

    function targetView(target, title) {
      const cardsList = h('div');
      const input = h('textarea', { 'aria-label': `新增${title}`, class: 'input', rows: 2 });
      const add = button('新增', () => {
        const text = input.value;
        return run('change', { target, change: { kind: 'add', text } }, () => {
          if (input.value === text) input.value = '';
        });
      });
      const element = h('section', {}, h('h3', { text: title }), cardsList, input,
        h('div', { class: 'insights-actions' }, add, button('撤销最近改动', () => run('undo', { target }))));
      return { element, update: view => cardsList.replaceChildren(...renderCards(target, title, view)) };
    }

    function renderCards(target, title, view) {
      return view.entries.map((entry, position) => {
        const value = h('textarea', { 'aria-label': `${title}第 ${position + 1} 条`, class: 'input', rows: 2 });
        value.value = entry.text;
        const change = { index: entry.index ?? position, hash: entry.hash };
        const source = entry.injection?.last;
        const meta = entry.meta;
        const provenance = meta?.importedFrom || meta?.source;
        const canOpenSource = source ? H.state.convs.has(source.conversationId) : false;
        return h('div', { class: 'insights-card' }, value,
          provenance ? h('p', { class: 'insights-meta', text: `${provenance}${meta.at ? ' · ' + new Date(meta.at).toLocaleString('zh-CN') : ''}` }) : null,
          h('p', { class: 'insights-meta', text: source
            ? `注入记录 ${entry.injection.count} 次 · ${source.title || source.conversationId} · ${new Date(source.at).toLocaleString('zh-CN')}` : '暂无注入记录' }),
          h('div', { class: 'insights-actions' },
            canOpenSource ? button('打开来源会话', () => { H.automation.showChat(); return H.actions.open(source.conversationId, { turnId: source.turnId }); }) : null,
            button('保存', () => run('change', { target, change: { ...change, kind: 'edit', text: value.value } })),
            button('删除', () => { if (window.confirm('删除这条记忆？')) return run('change', { target, change: { ...change, kind: 'delete' } }); })));
      });
    }

    const user = targetView('user', '个人偏好');
    const memory = targetView('memory', '工作记忆');

    async function refresh() {
      const id = ++revision;
      try {
        const data = await api.get();
        if (id !== revision) return;
        user.update(data.targets.user);
        memory.update(data.targets.memory);
        status.textContent = '';
      } catch (error) { if (id === revision) status.textContent = error.message; }
    }

    async function scan() {
      try {
        const data = await api.get('external=1');
        const sources = data.external.map(source => {
          const rows = source.candidates.map(item => h('div', { class: 'insights-actions' }, h('span', { text: item.text }),
            item.problem ? h('span', { text: item.problem }) : button('导入', () => {
              if (window.confirm(`将这条内容导入${item.target === 'user' ? '个人偏好' : '工作记忆'}？`)) {
                return run('import', { items: [{ text: item.text, target: item.target, sourcePath: source.path }] });
              }
            })));
          return h('details', { class: 'insights-card' }, h('summary', { text: `${source.label} · ${rows.length} 条` }),
            h('p', { class: 'insights-meta', text: source.error || `${source.path} · ${new Date(source.modifiedAt).toLocaleString('zh-CN')}` }), ...rows);
        });
        external.replaceChildren(...sources);
        if (!sources.length) external.textContent = '未找到可导入的本地记忆。';
      } catch (error) { status.textContent = error.message; }
    }

    container.append(status, user.element, memory.element, h('h3', { text: '本地记忆来源' }), button('扫描来源', scan), external);
    void refresh();
    return { refresh };
  } });
})();
