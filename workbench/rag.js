/* Local knowledge management, authorized capture and source navigation. */
(() => {
  'use strict';
  const H = window.H, h = H.h;
  // Build an in-memory adjacency list only from files explicitly picked together.
  H.noteLinks = files => {
    const nodes=files.map(({name,text})=>({name,text,incoming:new Set(),outgoing:new Set(),unresolved:new Set()}));
    const key=name=>name.normalize('NFC').replace(/\.md$/i,'').toLowerCase();
    const index=new Map();
    for(const node of nodes){
      const k=key(node.name);
      index.set(k,index.has(k)?null:node);
    }
    let count=0;
    for(const node of nodes){
      let fence='';
      for(const line of node.text.split(/\r?\n/)){
        const marker=/^\s*([\x60~]{3,})/.exec(line)?.[1];
        if(fence){if(marker?.startsWith(fence))fence='';continue;}
        if(marker){fence=marker;continue;}
        const visible=line.replace(/\x60+[^\x60]*\x60+/g,'');
        for(const m of visible.matchAll(/(?<!\\)\[\[([^\]\n]{1,500})\]\]|(?<!\\)\[[^\]\n]{0,500}\]\(([^)\n]{1,500})\)/g)){
          const raw=(m[1]||m[2]).split(/[|#]/)[0].trim();
          if(!raw||/^(?:[a-z]+:|\/\/)/i.test(raw)||(!m[1]&&!/\.md$/i.test(raw)))continue;
          if(++count>12000)throw Error('limit');
          let name=raw;
          try{name=decodeURIComponent(raw);}catch{}
          const k=key(name.split('/').at(-1));
          // The browser supplies basenames only. Never resolve an ambiguous name by selection order.
          const other=index.get(k);
          if(!other)node.unresolved.add(raw);
          else if(other!==node){node.outgoing.add(other);other.incoming.add(node);}
        }
      }
    }
    return nodes;
  };
  if(!window.document)return;
  const view = document.getElementById('knowledge-view'), entry = document.getElementById('btn-knowledge');
  const chat = document.getElementById('chat-view');
  if (!view || !entry) return;
  let generation = 0, operation = 0, current;
  const labels = { private: '私有', global: '全局', project: '项目', shared: '共享', bot: '指定 Bot' };
  const vectorLabels = { 'model-missing':'本地语义模型缺失', 'model-error':'本地语义模型出错', pending:'正在等待向量索引', ready:'语义索引可用', disabled:'语义索引已禁用' };
  const title = h('h1', { id: 'knowledge-title', tabindex: -1, text: '知识库' });
  const status = h('p', { class: 'market-meta', role: 'status' });
  const error = h('p', { class: 'market-notice', role: 'alert', hidden: true });
  const query = h('input', { class: 'input', type: 'search', 'aria-label': '检索知识库', placeholder: '输入问题或精确标识符' });
  const list = h('div', { class: 'knowledge-documents' });
  const detail = h('div', { class: 'knowledge-document-detail' });
  const projectPicker = h('select', { class: 'input', 'aria-label': '项目上下文' });
  const button = (text, onclick) => h('button', { type: 'button', class: 'btn', text, onclick });
  const input = (name, value = '') => h('input', { class: 'input', 'aria-label': name, placeholder: name, value });
  const field = (name, el) => h('label', { class: 'field' }, h('span', { class: 'field-label', text: name }), el);
  const context = () => projectPicker.value ? { projectId: projectPicker.value } : H.state.currentId ? { sessionId: H.state.currentId } : {};
  const report = message => { error.textContent = message; error.hidden = !message; };
  const storage = h('section', { 'aria-label':'栏目与原件' });
  const originals = H.knowledgeOriginals.mount(storage, {context, reload:load, report});
  const valueList = value => value.split(/[,，\n]/).map(item => item.trim()).filter(Boolean);

  const capture = h('section', { class: 'knowledge-capture', 'aria-label': '项目沉淀' });
  const policyLabels = { off: '关闭', confirm: '逐条确认', 'verified-only': '仅自动归档已验证的本人决定' };
  const states = { pending: '待确认', conflict: '存在冲突', archived: '已归档', rejected: '已拒绝', undone: '已撤回' };
  let captureRequest = 0;

  /** Keep a compact group in one tab stop and allow arrow-key navigation between actions. */
  function toolbar(label, controls) {
    const bar = h('div', { class: 'market-actions', role: 'toolbar', 'aria-label': label }, controls);
    controls.forEach((control, i) => {
      control.tabIndex = i ? -1 : 0;
      control.addEventListener('focus', () => {
        for (const other of controls) other.tabIndex = other === control ? 0 : -1;
      });
    });
    bar.addEventListener('keydown', event => {
      const i = controls.indexOf(event.target);
      const target = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: controls.length - 1 }[event.key];
      if (target === undefined || i < 0) return;
      event.preventDefault();
      controls[(target + controls.length) % controls.length].focus();
    });
    return bar;
  }

  /** Recheck the active session after every request, including retry and delayed turn events. */
  async function captures(fields = { op: 'list' }) {
    const sessionId = context().sessionId, seq = ++captureRequest;
    const active = () => !view.hidden && seq === captureRequest && context().sessionId === sessionId;
    const session = H.state.convs.get(sessionId);
    capture.replaceChildren();
    if (!sessionId || session?.origin !== 'user' || session.archived || session.memoryEnabled === false) {
      capture.append(h('p', { class: 'market-meta', text: '在当前本地项目对话中管理沉淀。' }));
      return;
    }
    const notice = h('p', { role: 'status', class: 'market-meta', text: '正在核对当前会话…' });
    capture.append(notice);
    try {
      const data = await H.api.knowledge('capture', { sessionId, ...fields });
      if (!active()) return;
      const policy = h('select', { class: 'input', 'aria-label': '项目沉淀策略',
        onchange: e => { if (active()) void captures({ op: 'policy', policy: e.target.value }); } },
        Object.entries(policyLabels).map(([value, text]) => h('option', { value, text, selected: value === data.policy })));
      const feedback = { accept: '已归档。', undo: '已撤回。', reject: '已拒绝。', policy: '策略已更新。' };
      notice.textContent = (feedback[fields.op] ?? '') + (data.policy === 'off' ? '关闭后不再收集新候选。' :
        '策略用于整个项目。此处只显示本会话来源，助手结论始终需要本人确认。');
      capture.append(h('div', { class: 'market-actions' }, field('项目沉淀策略', policy),
        button('刷新候选', () => { if (active()) void captures(); })));
      const cards = h('div', { class: 'knowledge-documents' });
      for (const item of data.items) {
        if (item.source?.sessionId !== sessionId || !states[item.state]) continue;
        const { id, revision, source } = item;
        const decide = op => { if (active()) void captures({ op, id, revision }); };
        const controls = [button('查看来源回合', () => {
          if (active()) void H.actions.open(sessionId, { turnId: source.turnId });
        })];
        if (item.state === 'archived') controls.push(button('撤回归档', () => decide('undo')));
        if (data.policy !== 'off' && ['pending', 'conflict'].includes(item.state)) {
          controls.push(button(item.state === 'conflict' ? '确认并存' : '确认归档', () => decide('accept')),
            button('拒绝', () => decide('reject')));
        }
        cards.append(h('article', { class: 'knowledge-row' },
          h('div', { class: 'market-meta', text: item.title + ' · ' + states[item.state] }),
          h('details', {}, h('summary', { text: item.text, title: '展开核对证据与来源' }),
            h('p', { text: item.reason }), h('p', { class: 'market-meta', text: '来源回合 ' + source.turnId + ' · ' + source.endedAt }),
            h('p', { class: 'market-meta', text: '证据 SHA-256 ' + source.evidenceHash })),
          toolbar(item.title + '操作', controls)));
      }
      capture.append(cards);
      if (['accept', 'undo'].includes(fields.op)) { detail.replaceChildren(); await load(); }
    } catch (failure) {
      if (!active()) return;
      notice.textContent = failure.message || '未能读取当前项目。';
      capture.append(button('重试', () => { if (active()) void captures(fields); }),
        button('重新核对', () => { if (active()) void captures(); }));
    }
  }

  /** Distinguish actual semantic retrieval from degraded exact lookup and pending index work. */
  function statusOf(value) {
    const healthy = value.vector === 'ready' && !value.degraded;
    const mode = value.mode === 'hybrid' && healthy ? '本地语义检索'
      : value.mode === 'hybrid' ? '本地语义检索（索引不完整）'
      : (healthy ? '' : '语义模型未就绪 · ') + '仅精确定位';
    status.textContent = [mode, vectorLabels[value.vector] ?? value.vector, value.keyword === 'fts5' ? '全文索引' : '逐项扫描'].join(' · ');
  }
  /** Reauthorize the exact target on every click, including references outside the current document. */
  async function section(ref) {
    const page = generation, version = ++operation, scope = context();
    const active = () => page === generation && version === operation && JSON.stringify(scope) === JSON.stringify(context());
    report('');
    detail.replaceChildren();
    try {
      const { documentId, version: documentVersion, sectionId } = ref;
      const result = await H.api.knowledge('originals', { ...scope, op: 'readSection', documentId, version: documentVersion, sectionId });
      if (!active()) return;
      const heading = h('h2', { tabindex: -1, text: result.filename + ' · v' + result.version });
      const links = result.related.map(link => {
        const text = link.relation === 'reference' ? ['引用', link.filename, link.headingPath.join(' / ')].filter(Boolean).join(' · ')
          : link.relation === 'next' ? '下一节' : '上一节';
        const control = button(text, () => void section(link));
        control.title = text + ' · v' + link.version;
        return control;
      });
      links.push(button('关闭章节', () => { detail.replaceChildren(); query.focus(); }));
      detail.replaceChildren(heading, h('p', { class: 'market-meta', text: result.headingPath.join(' / ') + ' · ' +
        result.startLine + '–' + result.endLine + ' 行 · UTF-16 [' + result.startOffset + ', ' + result.endOffset + ') · SHA-256 ' + result.sha256 }),
        h('pre', { text: result.text }), toolbar('章节导航', links));
      heading.focus();
    } catch (failure) { if (active()) report(failure.message); }
  }
  async function load() {
    const version = ++operation, page = generation;
    void originals.refresh();
    report('');
    list.replaceChildren(h('p', { text: '正在读取资料…' }));
    try {
      const data = await H.api.knowledge('', context());
      if (page !== generation || version !== operation) return;
      current = data;
      statusOf(data.status);
      const markdown = data.items.filter(doc => !doc.format || doc.format === 'markdown');
      list.replaceChildren(...markdown.map(doc => h('div', { class: 'knowledge-row' },
        button(doc.filename, () => void open(doc.id)), h('span', { class: 'market-meta', text: [labels[doc.scope.kind], doc.category, ...doc.tags, `v${doc.version}`, doc.active ? '' : '已停用'].filter(Boolean).join(' · ') }))));
      if (!markdown.length) list.append(h('p', { text: '当前范围暂无 Markdown 资料。' }));
    } catch (e) { if (page === generation && version === operation) { list.replaceChildren(); report(e.message); } }
  }
  async function open(id) {
    const version = ++operation, page = generation;
    report('');
    try {
      const data = await H.api.knowledge('preview', { ...context(), id });
      if (generation === page && operation === version) editor(data.document, data.markdown);
    } catch (e) { if (page === generation && version === operation) report(e.message); }
  }
  function editor(doc, markdown = '', filename = '') {
    const page = generation;
    const name = input('Markdown 文件名', doc?.filename ?? filename);
    const category = input('分类', doc?.category ?? '通用');
    const tags = input('标签，以逗号分隔', doc?.tags.join(', ') ?? '');
    const scope = h('select', { class: 'input', 'aria-label': '资料范围' }, Object.entries(labels).filter(([key]) => key !== 'project' || current?.projectId)
      .map(([value, text]) => h('option', { value, text })));
    scope.value = doc?.scope.kind ?? (current?.projectId ? 'project' : 'private');
    const grants = input('共享项目 ID，以逗号分隔', doc?.scope.projectIds?.join(', ') ?? '');
    const options = h('select', { class: 'input', multiple: true, 'aria-label': '允许读取的 Bot' }, (current?.bots ?? []).map(bot => h('option', { text: bot.title, value: bot.id })));
    for (const option of options.options) option.selected = doc?.scope.botIds?.includes(option.value) ?? false;
    const text = h('textarea', { class: 'input knowledge-markdown', 'aria-label': 'Markdown 原文', rows: 12 }); text.value = markdown;
    const readOnly = doc && !doc.canManage;
    for (const field of [name, category, tags, scope, grants, options, text]) field.disabled = Boolean(readOnly);
    const botField = field('Bot 授权', options), projectField = field('共享项目', grants);
    const adjust = () => { botField.hidden = !['shared', 'bot'].includes(scope.value); projectField.hidden = scope.value !== 'shared'; };
    adjust(); scope.addEventListener('change', adjust);
    async function change(action, payload) {
      report('');
      for (const node of controls.children) node.disabled = true;
      try {
        await H.api.knowledge(action, { ...context(), ...payload });
        if (page !== generation) return;
        detail.replaceChildren();
        await load();
      } catch (e) { if (page === generation) report(e.message); }
      finally { for (const node of controls.children) node.disabled = false; }
    }
    const controls = h('div', { class: 'market-actions' });
    if (!readOnly) controls.append(button(doc ? '保存' : '添加到知识库', () => {
      const botIds = [...options.selectedOptions].map(item => item.value);
      const projectIds = valueList(grants.value);
      const kind = scope.value;
      const visibility = kind === 'project' ? { kind, projectId: current.projectId } : kind === 'bot' ? { kind, botIds } : kind === 'shared' ? { kind, projectIds, botIds, userIds: doc?.scope.userIds ?? [] } : { kind };
      const document = { filename: name.value, markdown: text.value, category: category.value, tags: valueList(tags.value), scope: visibility };
      void change(doc ? 'update' : 'documents', doc ? { id: doc.id, patch: { ...document, expectedRevision: doc.revision } } : { document });
    }));
    if (doc && !readOnly) controls.append(button(doc.active ? '停用' : '启用', () => void change('update', { id: doc.id, patch: { active: !doc.active, expectedRevision: doc.revision } })),
      button('移除', async () => { if (await H.confirm({ title: '移除此资料', body: doc.filename, ok: '移除' })) await change('remove', { id: doc.id, revision: doc.revision }); }));
    if (doc) controls.append(button('导出原文', () => {
      const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
      h('a', { href: url, download: doc.filename }).click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }));
    controls.append(button('关闭', () => detail.replaceChildren()));
    detail.replaceChildren(h('h2', { text: doc ? doc.filename : '添加 Markdown' }), field('文件名', name), field('分类', category), field('标签', tags), field('作用域', scope), projectField, botField, field('Markdown', text), controls);
    name.focus();
  }
  async function search(event) {
    event.preventDefault();
    const term = query.value.trim();
    if (!term) { await load(); return; }
    const page = generation, version = ++operation;
    report('');
    detail.replaceChildren();
    list.replaceChildren(h('p', { text: '正在检索…' }));
    try {
      const result = await H.api.knowledge('search', { ...context(), query: term });
      if (page !== generation || version !== operation) return;
      statusOf(result.status);
      list.replaceChildren(...result.hits.map(hit => h('div', { class: 'knowledge-row' }, button(hit.filename, () => void section(hit)),
        h('span', { class: 'market-meta', text: `${({ semantic: '语义命中', hybrid: '语义与字面命中', keyword: '精确定位' })[hit.match]} · ${hit.headingPath.join(' / ')} · ${hit.startLine}–${hit.endLine} 行 · v${hit.version}` }), h('p', { text: hit.snippet }))));
      if (!result.hits.length) list.append(h('p', { text: '没有符合条件的资料。' }));
    } catch (e) { if (page === generation && version === operation) { list.replaceChildren(); report(e.message); } }
  }
  const file = H.filePicker({ 'aria-label':'导入 Markdown', accept: '.md,.markdown', onchange: async event => {
    const selected = event.target.files[0], page = generation;
    event.target.value = '';
    if (!selected) return;
    try {
      if (selected.size > 1024 * 1024) throw Error('文件超过 1 MiB');
      const text = new TextDecoder('utf-8', { fatal: true }).decode(await selected.arrayBuffer());
      if (page === generation) editor(undefined, text, selected.name);
    } catch (e) { if (page === generation) report(e.message); }
  }});
  async function index() {
    const page = generation;
    report('');
    try { await H.api.knowledge('index', context()); if (page === generation) await load(); }
    catch (e) { if (page === generation) report(e.message); }
  }
  const bilingual=(zh,en)=>document.documentElement.lang==='en'?en:zh;
  const notes=h('input',{type:'file',accept:'.md',multiple:true,hidden:true,id:'obsidian-notes'});
  const linkButton=button('Obsidian 笔记关联',()=>notes.click());
  linkButton.setAttribute('data-ui-label','');
  notes.addEventListener('change',async()=>{
    const selected=Array.from(notes.files||[]),page=generation,version=++operation;
    notes.value='';
    if(!selected.length)return;
    const active=()=>page===generation&&version===operation&&!view.hidden;
    try{
      if(selected.length>200||selected.some(f=>!/\.md$/i.test(f.name)||f.size>1048576)||selected.reduce((n,f)=>n+f.size,0)>8388608)throw Error('limit');
      const files=[];
      for(const f of selected){
        if(!active())return;
        files.push({name:f.name,text:new TextDecoder('utf-8',{fatal:true}).decode(await f.arrayBuffer())});
      }
      if(!active())return;
      const nodes=H.noteLinks(files);
      const pick=h('select',{class:'input','data-native':'','aria-label':bilingual('所选笔记','Selected notes')},
        nodes.map((n,i)=>h('option',{value:String(i),text:(i+1)+' · '+n.name})));
      const links=h('div',{class:'note-links'});
      const go=node=>{
        pick.value=String(nodes.indexOf(node));
        const group=(label,items)=>h('div',{class:'market-actions'},h('strong',{text:label+' ('+items.size+')'}),
          ...[...items].map(item=>button(item.name,()=>go(item))));
        links.replaceChildren(group(bilingual('链接到','Links to'),node.outgoing),group(bilingual('反向链接','Backlinks'),node.incoming),
          h('p',{class:'market-meta',text:bilingual('未选择或重名','Not selected or ambiguous')+' ('+node.unresolved.size+') '+
            [...node.unresolved].slice(0,15).join(' · ')}),
          h('pre',{class:'detail-pre',text:node.text.slice(0,1600)}),
          button(bilingual('预览导入此笔记','Review import'),()=>editor(undefined,node.text,node.name)));
      };
      pick.addEventListener('change',()=>go(nodes[Number(pick.value)]));
      go(nodes[0]);
      error.hidden=true;
      detail.replaceChildren(h('h2',{text:bilingual('笔记关联','Note links')}),
        h('p',{class:'market-meta',text:bilingual('只在本机分析所选 Markdown 文件。按文件名匹配，同名不自动关联。保存前不会写入知识库。','Only the selected Markdown files are read locally. Duplicate filenames are left unresolved. Nothing is imported until you save.')}),pick,links);
      detail.scrollIntoView({block:'nearest'});pick.focus();
    }catch(e){if(active())report(e.message==='limit'?bilingual('请选择最多 200 篇 Markdown，单篇 1 MiB，总计 8 MiB、链接最多 12000 条。','Select up to 200 Markdown files, 1 MiB each and 8 MiB total, with at most 12,000 links.'):bilingual('无法读取所选 UTF-8 笔记。','Could not read the selected notes as UTF-8.'));}
  });
  function mention() {
    H.automation.showChat();
    const draft = document.getElementById('input').value;
    H.composer.setText(draft.includes('@知识库') ? draft : `@知识库 ${draft}`);
  }
  // Each area stays mounted so a search, file selection or pending review survives navigation.
  const documents=h('section',{class:'vault-files',tabindex:-1,'aria-label':'文档与检索'},
    h('div',{class:'vault-heading'},h('h2',{text:'文档与检索'}),button('在对话中引用知识库',mention)),
    h('form',{class:'market-actions',onsubmit:search},query,h('button',{type:'submit',class:'btn primary',text:'检索'})),
    status,error,list,detail,
    h('div',{class:'market-actions vault-tools'},button('新建 Markdown',()=>editor()),
      h('div',{class:'field'},h('span',{class:'field-label',text:'导入 Markdown'}),file),
      linkButton,notes,button('更新语义索引',index)));
  const scope=h('section',{class:'vault-scope',tabindex:-1,'aria-label':'项目上下文与沉淀'},
    h('h2',{text:'项目沉淀'}),h('p',{class:'vault-hint',text:'核对来源与证据，决定哪些结论可长期保留。'}),capture);
  storage.className='vault-originals';storage.tabIndex=-1;
  function jump(label,icon,target){
    const control=button(label,()=>{target.focus({preventScroll:true});target.scrollIntoView({block:'start'});});
    control.prepend(H.icon(icon));return control;
  }
  view.append(h('div',{class:'market-shell vault-home'},
    h('header',{class:'market-header'},h('div',{},title,h('p',{text:'保存项目资料与决定，检索原文，在下一轮对话中引用。'})),
      button('返回对话',()=>H.automation.showChat())),
    h('div',{class:'vault-navigation'},field('项目上下文',projectPicker),
      h('nav',{'aria-label':'知识库分区'},jump('文档','file',documents),jump('栏目与原件','folder',storage),jump('项目沉淀','check-circle',scope))),
    documents,storage,scope));
  projectPicker.addEventListener('change', () => { generation++; detail.replaceChildren(); void captures(); void load(); });
  window.addEventListener('harness:event', ({ detail: event }) => {
    if (!view.hidden && context().sessionId && event?.type === 'turn' && event.turn?.conversationId === context().sessionId &&
        event.turn.status !== 'running') void captures();
  });
  function hide() { if (view.hidden) return; originals.clear(); captureRequest++; capture.replaceChildren(); generation++; view.hidden = true; entry.removeAttribute('aria-current'); detail.replaceChildren(); }
  function show() {
    if (!view.hidden) return;
    H.automation.showChat();
    H.composer.dismissPopups();
    H.layout.closeNarrowLeft();
    generation++; view.hidden = false; chat.hidden = true;
    document.getElementById('chat-tab').setAttribute('aria-selected', 'false');
    entry.setAttribute('aria-current', 'page');
    projectPicker.replaceChildren(h('option', { value: '', text: '当前会话' }), ...H.state.projects.map(project => h('option', { value: project.id, text: project.name })));
    query.value = '';
    title.focus();
    void captures();
    void load();
  }
  entry.addEventListener('click', show);
  H.knowledge = { hide };
})();
