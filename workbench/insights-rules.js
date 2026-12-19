/* 我的Trutina · 规则单源 */
(() => {
  'use strict';
  const H = window.H;
  const h = H.h;
  const fmtBytes = bytes => bytes == null ? '—' : bytes < 1024 ? bytes + ' B' : (bytes / 1024).toFixed(1) + ' KB';
  H.insights.register({ id: 'rules', title: '规则单源', order: 6, mount(container, api) {
    const status = h('p', { role: 'status', class: 'insights-meta' });
    const effective = h('div', { class: 'insights-rules-effective' });
    const listing = h('div');
    const candidates = h('div');
    const preview = h('div');
    const entry = h('textarea', { class: 'input', rows: 2, 'aria-label': '新规则' });
    const paths = h('textarea', { class: 'input', rows: 3, 'aria-label': 'AGENTS.md 绝对路径，每行一份' });
    const destination = h('input', { class: 'input', 'aria-label': '导出目标 AGENTS.md 绝对路径' });
    const client = h('select', { class: 'input', 'aria-label': '导出客户端' },
      h('option', { value: 'codex', text: 'Codex' }), h('option', { value: 'zcode', text: 'ZCode' }));
    let busy = false;
    const button = (text, onclick) => h('button', { type: 'button', class: 'btn ghost', text, onclick });
    async function run(action) {
      if (busy) return;
      busy = true;
      status.textContent = '';
      try { await action(); }
      catch (error) { status.textContent = error.message; }
      finally { busy = false; }
    }
    async function mutate(action, body) {
      await api.post(action, body);
      preview.replaceChildren();
      await refresh();
    }
    /* The selection the host loader made, shown as metadata only: no rule text is rendered here. */
    function effectiveCard(scope) {
      const rows = scope.name
        ? [
            ['生效文件', scope.name],
            ['作用域', scope.project],
            ['内容签名', scope.digest],
            ['文件大小', fmtBytes(scope.bytes)],
            ['已加载', fmtBytes(scope.loadedBytes) + (scope.truncated ? `（超过 ${fmtBytes(scope.limit)}，其余未加载）` : '（完整）')],
            ['文件更新时间', scope.updatedAt ? scope.updatedAt.replace('T', ' ').slice(0, 19) + ' UTC' : '—'],
          ]
        : [
            ['生效文件', '未找到规则'],
            ['作用域', scope.project],
            ['查找位置', scope.candidates.join(' → ')],
          ];
      return h('div', { class: 'insights-card', dataset: { rulesScope: scope.project } },
        h('h4', { text: scope.name ? `当前生效：${scope.name}` : '当前生效：未找到规则' }),
        h('dl', { class: 'insights-rules-facts' }, rows.flatMap(([label, value]) => [h('dt', { text: label }), h('dd', { text: value })])),
        scope.truncated ? h('p', { class: 'insights-status', dataset: { level: 'warn' }, text: '规则文件超过加载上限，模型只看到前面的部分。' }) : null);
    }
    async function refresh() {
      try {
        const data = await api.get();
        const scopes = data.projectRules || [];
        effective.replaceChildren(...(scopes.length
          ? scopes.map(effectiveCard)
          : [h('p', { class: 'insights-meta', text: '还没有会话关联的项目，无法显示生效规则。' })]));
        listing.replaceChildren(...data.rules.map(rule => {
          const text = h('textarea', { class: 'input', rows: 2, 'aria-label': '规则正文' });
          text.value = rule.text;
          const enabled = h('input', { type: 'checkbox', checked: rule.enabled });
          return h('div', { class: 'insights-card' }, text,
            rule.source ? h('p', { class: 'insights-meta', text: rule.source }) : null,
            h('div', { class: 'insights-actions' }, h('label', {}, enabled, '启用'),
              button('保存', () => run(() => mutate('save', { id: rule.id, text: text.value, enabled: enabled.checked }))),
              button('删除', () => { if (window.confirm('删除这条规则？')) return run(() => mutate('delete', { id: rule.id })); })));
        }));
      } catch (error) { status.textContent = error.message; }
    }
    async function scan() {
      const data = await api.post('scan', { paths: paths.value.split(/\r?\n/).map(path => path.trim()).filter(Boolean) });
      candidates.replaceChildren(...data.sources.map(source => {
        const rows = source.candidates.map(candidate => h('div', { class: 'insights-card' },
          h('p', { text: `${candidate.line} · ${candidate.text}` }),
          candidate.conflicts.length ? h('p', { text: `可能冲突：${candidate.conflicts.join('；')}` }) : null,
          candidate.duplicate ? h('p', { text: '已收录' }) : button('收录', () => run(async () => {
            await mutate('save', { text: candidate.text, source: `${source.path}:${candidate.line}`, enabled: !candidate.conflicts.length });
            await scan();
          }))));
        return h('details', { open: true }, h('summary', { text: `${source.path} · ${source.found ? `${rows.length} 条候选` : '文件不存在'}` }), ...rows);
      }));
    }
    async function plan() {
      const targets = [{ client: client.value, path: destination.value.trim() }];
      const data = await api.post('preview', { targets });
      const files = data.files.map(file => h('div', { class: 'insights-card' }, h('p', { text: file.path }),
        h('h4', { text: '当前受管区块' }), h('pre', { text: file.before || '尚无受管区块' }),
        h('h4', { text: '写入后的受管区块' }), h('pre', { text: file.after })));
      preview.replaceChildren(...files, button('确认写入', () => run(async () => {
        const result = await api.post('apply', { targets, planHash: data.planHash, confirmed: true });
        preview.replaceChildren();
        status.textContent = `导出完成，备份保存在 ${result.backup.directory}`;
      })));
    }
    for (const control of [client, destination]) control.addEventListener('input', () => preview.replaceChildren());
    container.append(status, h('h3', { text: '当前项目生效规则' }),
      h('p', { class: 'insights-meta', text: '宿主只加载项目内 .harness/rules.md（根目录与子目录同路径），不再回退 AGENTS.md 或 CLAUDE.md；这里只显示实际选中的文件、作用域、内容签名和截断状态，不显示规则正文。' }),
      effective, h('h3', { text: '个人规则' }), listing, entry,
      button('新增', () => run(async () => { await mutate('save', { text: entry.value }); entry.value = ''; })),
      h('h3', { text: '从本机规则文件收录' }), h('p', { text: '填写 AGENTS.md 的绝对路径，每行一份，最多四份。' }), paths,
      button('扫描', () => run(scan)), candidates,
      h('h3', { text: '导出受管区块' }), client, destination, button('预览变更', () => run(plan)), preview);
    void refresh();
    return { refresh };
  } });
})();
