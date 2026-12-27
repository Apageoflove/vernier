/* Workspace controls are operator actions and never registered as model tools. */
(() => {
  const H = window.H;
  const h = H.h;
  const entry = document.getElementById('btn-workspaces');
  entry.addEventListener('click', () => openPanel(false));
  document.getElementById('btn-remote-hosts').addEventListener('click', () => openPanel(true));
  async function openPanel(remote) {
    const label = remote ? '远程主机' : '工作树';
    const states = { active:['worktree','使用中'], merged:['check-circle','已合并'], discarded:['archive','已丢弃'], missing:['alert','目录缺失'], archived:['archive','已归档'] };
    const repo = h('input', { value: H.project() || H.state.selectedProject, placeholder: 'Git 仓库绝对路径', 'aria-label': 'Git 仓库' });
    const title = h('input', { placeholder: '会话标题', 'aria-label': '会话标题' });
    const list = h('div'), preview = h('pre'), feedback = h('p', { role: 'status' });
    const dialog = h('dialog', { class: 'modal workspace-dialog', 'aria-label': label });
    const button = (text, fn) => {
      const b = h('button', { class:'btn', type: 'button', text });
      b.onclick = async () => {
        b.disabled = true; feedback.textContent = '';
        try { await fn(); } catch (error) { feedback.textContent = error.message; }
        finally { b.disabled = false; }
      };
      return b;
    };
    async function refresh() {
      const { workspaces, orphans } = await H.api.worktrees();
      list.replaceChildren();
      for (const w of workspaces) {
        const [symbol, state] = states[w.state] ?? ['info','状态未知'];
        const row = h('section', {class:'workspace-record'}, h('strong', {}, H.icon('worktree'), w.branch), h('span', {class:'workspace-status'}, H.icon(symbol), state), h('div', {class:'workspace-path',text:w.path}));
        if (w.state === 'missing') row.append(button('从分支重建', async () => { await H.api.worktree(w.id, 'restore'); await refresh(); }));
        else if (w.state !== 'discarded') {
          row.append(button('打开会话', async () => { await H.actions.open(w.conversationId); dialog.close(); }), button('查看改动', async () => {
            const d = await H.api.worktree(w.id, 'diff'); preview.textContent = [d.files, d.patch, d.truncated ? '差异过长，已截断' : ''].filter(Boolean).join('\n');
          }));
          for (const [action, label] of [['merge','合并'],['squash','压缩合并'],['push','推送'],['discard','丢弃工作树']]) {
            row.append(button(label, async () => {
              const target = action === 'push' ? 'origin' : action === 'discard' ? `${w.path}（保留分支）` : `${w.parentPath ?? w.repoRoot} · ${w.baseRef}`;
              if (!await H.confirm({ title: label, body: `${w.branch} → ${target}`, ok: label, danger: true })) return;
              await H.api.worktree(w.id, 'finish', { action, confirm: `${w.id}:${action}` });
              if (action !== 'push') window.dispatchEvent(new Event('harness:worktree-changed'));
              await refresh();
            }));
          }
        }
        list.append(row);
      }
      for (const path of orphans) list.append(h('p', { text: `未登记的工作树：${path}` }));
    }
    dialog.append(h('h2', {}, H.icon(remote ? 'remote-host' : 'worktree'), label));
    if (!remote) {
      const paths = h('datalist', {id:'workspace-projects'}, ...H.state.projects.map(p => h('option', {value:p.path})));
      repo.setAttribute('list', paths.id);
      let draft, timer, generation = 0;
      const planned = h('p', {role:'status'});
      const create = button('创建并打开会话', async () => {
        const { conversation } = await H.api.createWorktree({ repoRoot: repo.value, title: title.value, id:draft.id });
        H.state.convs.set(conversation.id, conversation);
        window.dispatchEvent(new CustomEvent('harness:worktree-changed', { detail: { id: conversation.id, repo: repo.value } }));
        await H.actions.open(conversation.id); dialog.close();
      });
      function updatePlan() {
        const generationAtInput = ++generation;
        create.disabled = true; draft = undefined; planned.textContent = ''; clearTimeout(timer);
        if (!repo.value.trim()) return;
        timer = setTimeout(async () => {
          try {
            const value = await H.api.previewWorktree({repoRoot:repo.value,title:title.value});
            if (generationAtInput !== generation) return;
            draft = value; planned.textContent = value.baseRef + ' → ' + value.branch + ' · ' + value.path; create.disabled = false;
          } catch (error) { if (generationAtInput === generation) planned.textContent = error.message; }
        }, 200);
      }
      repo.oninput = title.oninput = updatePlan; updatePlan();
      dialog.append(paths, repo, title, planned, create, list, preview);
    } else {
      if (window.harnessDesktop?.connectHost) {
        const host = h('input', { placeholder: 'SSH 别名或 user@host', 'aria-label': '远程主机' });
        const backend = h('input', { placeholder: '/opt/Trutina/resources/backend', 'aria-label': '远端 backend 目录' });
        const saved = h('datalist', {id:'saved-ssh-hosts'});
        host.setAttribute('list', saved.id);
        let hosts = [];
        try { hosts = JSON.parse(localStorage.getItem('zh.ssh.hosts') ?? '[]'); } catch { /* empty host history */ }
        if (!Array.isArray(hosts)) hosts = [];
        saved.append(...hosts.map(item => h('option', { value:item.host })));
        host.onchange = () => { const item = hosts.find(item => item.host === host.value); if (item) backend.value = item.backend; };
        const connection = h('p', {class:'workspace-status',role:'status'});
        const status = (symbol, message) => connection.replaceChildren(H.icon(symbol), message);
        dialog.append(saved, connection);
        dialog.append(h('p', { text: '选择系统 SSH 已信任的 Linux 主机。远端需已安装 Node 24 和Trutina后端。关闭远程窗口即可断开。' }), host, backend,
          button('通过 SSH 连接', async () => { const selected = {host:host.value.trim(), backend:backend.value.trim()};
            status('remote-host', '正在连接 ' + selected.host);
            try { await window.harnessDesktop.connectHost(selected); }
            catch (error) { status('alert', '连接失败'); throw error; }
            status('remote-host', '已打开远程窗口 · ' + selected.host);
            localStorage.setItem('zh.ssh.hosts', JSON.stringify([selected, ...hosts.filter(item => item.host !== selected.host)].slice(0, 30))); }));
      } else dialog.append(h('p', {class:'workspace-status'}, H.icon('remote-host'), 'SSH 主机连接仅在桌面版提供。'));
      const devices = h('div');
      async function showDevices() {
        const result = await H.api.remote('status'); devices.replaceChildren();
        for (const device of result.devices) {
          const role = device.role === 'viewer' ? 'operator' : 'viewer';
          devices.append(h('p', {}, device.name + ' · ' + device.role, button(role === 'operator' ? '允许发送消息' : '设为只读', async () => { await H.api.remote('change', {id: device.id, role}); await showDevices(); }), button('吊销', async () => {await H.api.remote('change', {id:device.id, role:'revoke'}); await showDevices();})));
        }
      }
      dialog.append(h('h2', {text:'配对另一台设备'}), h('p', {text:'在另一台设备用 SSH 将相同的回环端口转发到本机，然后打开配对地址。'}), button('生成五分钟配对码', async () => {
        const pair = await H.api.remote('start');
        feedback.textContent = location.origin + '/m/#' + pair.id + '　配对码 ' + pair.code;
      }), button('刷新设备', showDevices), button('断开全部', async () => { await H.api.remote('change', {id:'*', role:'revoke'}); await showDevices(); }), devices);
    }
    dialog.append(feedback, button('关闭', () => dialog.close()));
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    document.body.append(dialog); dialog.showModal();
    if (!remote) { try { await refresh(); } catch (error) { feedback.textContent = error.message; } }
  }
})();
