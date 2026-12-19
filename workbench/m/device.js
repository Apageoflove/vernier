(() => {
  const appearance = matchMedia('(prefers-color-scheme: dark)');
  const applyAppearance = () => { document.documentElement.dataset.theme = appearance.matches ? 'dark' : 'light'; };
  applyAppearance();
  appearance.addEventListener('change', applyAppearance);
  const el = id => document.getElementById(id);
  const pairId = location.hash.slice(1); history.replaceState(null, '', location.pathname);
  let token = '', current = '', operator = false, refreshing = false;
  async function api(action, body = {}) {
    const res = await fetch('/api/chat/remote/' + action, {method:'POST', headers:{'Content-Type':'application/json', ...(token ? {Authorization:'Device ' + token} : {})}, body: JSON.stringify(body)});
    const result = await res.json(); if (!res.ok) throw Error(result.error); return result;
  }
  function safe(fn) { return async event => { event?.preventDefault(); try { await fn(); el('status').textContent = ''; } catch (e) { el('status').textContent = e.message; } }; }
  async function read() {
    if (!current) return;
    const id = current; const { turns } = await api('device/read', {id}); if (id !== current) return;
    el('turns').replaceChildren(...turns.map(t => { const p = document.createElement('p'); p.textContent = `${t.user}\n${t.text}\n${t.status}`; for (const approval of t.approvals) {
      const label = document.createElement('strong'); label.textContent = approval.tool + ' · ' + approval.summary; p.append(label);
      if (operator) for (const [decision, text] of [['allow','允许一次'],['deny','拒绝']]) {
        const button = document.createElement('button'); button.textContent = text;
        button.onclick = safe(async () => { await api('device/approval',{id,approvalId:approval.id,decision}); await read(); }); p.append(button);
      }
    } return p; }));
  }
  async function refresh() {
    if (!token || refreshing) return; refreshing = true;
    try {
      const result = await api('device/list'); operator = result.role === 'operator';
      el('send').hidden = !current || !operator;
      el('list').replaceChildren(...result.conversations.map(c => { const b = document.createElement('button'); b.textContent = c.title; b.onclick = safe(async () => { current = c.id; await read(); el('send').hidden = !operator; }); return b; }));
      await read();
    } finally { refreshing = false; }
  }
  el('pair').onsubmit = safe(async () => { const result = await api('claim', {id:pairId, name:el('name').value, code:el('code').value}); token = result.token; el('pair').reset(); el('pair').hidden = true; await refresh(); });
  el('send').onsubmit = safe(async () => { const text = el('send').querySelector('textarea'); await api('device/send', {id:current, text:text.value}); text.value = ''; await read(); });
  el('abort').onclick = safe(() => api('device/abort', {id:current}));
  setInterval(() => { if (!document.hidden) void safe(refresh)(); }, 4000);
})();
