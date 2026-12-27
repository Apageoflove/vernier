/* Project work items opened from 中台, with explicit revision approval and host-issued check-run evidence. */
(() => {
  'use strict';
  const H = window.H;
  const h = H.h;
  const view = document.getElementById('automation-view');
  const actions = view?.querySelector('.automation-header .automation-actions');
  if (!actions || document.getElementById('work-items-dialog')) return;

  const captions = { create: '新建', revise: '修订', close: '关闭', archive: '归档' };
  const button = (text, onclick, props = {}) => h('button', { type: 'button', class: 'btn', text, onclick, ...props });
  const meta = text => h('p', { class: 'automation-meta', text });
  const controls = (...children) => h('div', { class: 'automation-actions' }, children);
  /** Keep the field name independent of its options and current value. */
  function field(caption, input) {
    input.id = `work-item-field-${crypto.randomUUID()}`;
    return h('div', { class: 'automation-field' }, h('label', { for: input.id, text: caption }), input);
  }
  const status = h('p', { class: 'automation-message', role: 'status' });
  const projectLabel = meta('');
  const content = h('div', { class: 'automation-section' });
  const dialog = h('dialog', { id: 'work-items-dialog', class: 'modal folder-modal', 'aria-labelledby': 'work-items-title' },
    h('div', { class: 'automation-row-head' },
      h('h2', { id: 'work-items-title', text: '项目事项' }), button('退出事项视图', () => dialog.close(), { autofocus: true })),
    projectLabel, status, content);
  let active = null;
  view.append(dialog);
  actions.append(button('项目事项', open));
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    active = null;
    content.replaceChildren();
    status.textContent = '';
  });
  new MutationObserver(() => {
    if (view.hidden && dialog.open) dialog.close();
  }).observe(view, { attributes: true, attributeFilter: ['hidden'] });

  /** Resolve the current chat or workspace folder to its registered project ID. */
  function currentProject() {
    const state = H.state;
    const path = state.convs.get(state.currentId)?.project || state.draft.project || state.selectedProject;
    return path && state.projects.find(project => H.projectsLogic.samePath(project.path, path));
  }

  /** Discard responses after closing the dialog, switching the project, or leaving the request's view. */
  function current(session, version = session.version) {
    if (active !== session || !dialog.open || view.hidden || session.version !== version) return false;
    if (session.project?.id === currentProject()?.id) return true;
    dialog.close();
    return false;
  }

  /** Resolve scope afresh every time the operator opens the item view. */
  H.projectItems={open};
  function open() {
    if (dialog.open) return;
    const project = currentProject() || null;
    const session = { project, version: 0 };
    active = session;
    projectLabel.textContent = project?.name ?? '';
    dialog.showModal();
    if (project) loadList(session);
    else screen(session, '选择项目', meta('请先选择一个已登记的项目。'));
  }

  /** Send this view's fixed same-origin routes with the existing Workbench capability. */
  async function request(session, path, body) {
    const key = H.key();
    if (!key) throw new Error('缺少工作台认证，请从正常入口打开。');
    const headers = { Authorization: `Bearer ${key}` };
    const init = { headers, redirect: 'error' };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.method = 'POST';
      init.body = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetch('/api/chat/work-items/' + encodeURIComponent(session.project.id) + path, init);
    } catch {
      throw new Error('无法连接到事项服务');
    }
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || `事项请求失败（${response.status}）`);
    return result;
  }

  /** Focus each new view's heading so keyboard and screen-reader users follow the transition. */
  function screen(session, title, ...children) {
    const heading = h('h3', { text: title, tabindex: -1 });
    status.textContent = '';
    content.replaceChildren(heading, ...children.filter(Boolean));
    heading.focus();
    return ++session.version;
  }

  /** Run a read with inline failure feedback and retry tied to the same project. */
  async function load(session, { title, path, receive, back }) {
    if (!current(session)) return;
    const version = screen(session, title, back);
    status.textContent = '正在加载…';
    try {
      const result = await request(session, path);
      if (current(session, version)) receive(result);
    } catch (error) {
      if (!current(session, version)) return;
      screen(session, title, controls(back, button('重试加载', () => load(session, { title, path, receive, back }))));
      status.textContent = error.message;
    }
  }

  /** Allow a retry after failure and protect pending local actions against duplicate clicks. */
  async function perform(session, control, run) {
    if (control.disabled || !current(session)) return;
    const version = session.version;
    control.disabled = true;
    status.textContent = '';
    try {
      await run(version);
    } catch (error) {
      if (current(session, version)) status.textContent = error.message;
    } finally {
      control.disabled = false;
    }
  }

  /** Show active items and keep archived history available in the same project. */
  function loadList(session) {
    return load(session, { title: '事项列表', path: '', receive({ items }) {
      if (items.some(item => item.projectId !== session.project.id)) throw new Error('事项列表的项目范围不匹配');
      const itemButton = item => h('li', { class: 'automation-record' }, controls(
        button(item.title, () => loadDetail(session, item.id)), meta(item.status === 'closed' ? '已关闭' : '进行中')));
      const regular = items.filter(item => !item.archivedAt);
      const archived = items.filter(item => item.archivedAt);
      screen(session, '事项列表', controls(button('新建事项', () => edit(session)),
        button('Bot 工作空间与产物', () => void showBunny(session,regular.filter(item=>item.status==='open')))),
        regular.length ? h('ul', { class: 'automation-list' }, regular.map(itemButton)) : meta('当前项目没有事项'),
        archived.length ? h('details', {}, h('summary', { text: `已归档（${archived.length}）` }),
          h('ul', { class: 'automation-list' }, archived.map(itemButton))) : null);
    } });
  }

  /** Keep each assignment tied to a registered project and an explicit local conversation. */
  async function showBunny(session,items) {
    const project=session.project, conversationId=H.state.currentId;
    const back=button('返回事项',()=>loadList(session));
    const version=screen(session,'Bot 工作空间与产物',back,meta('读取中…'));
    const call=(op,fields={})=>H.api.skillSettings('bunny',{projectId:project.id,conversationId,op,...fields});
    const change=(label,op,fields)=>button(label,event=>perform(session,event.currentTarget,async expected=>{
      await call(op,fields());
      if(current(session,expected)) await showBunny(session,items);
    }));
    try {
      if(!conversationId) throw Error('请先打开本项目的一条对话');
      const {spaces,assignments,artifacts}=await call('library');
      if(!current(session,version) || conversationId!==H.state.currentId) return;
      const name=h('input',{class:'input',maxLength:120});
      const context=h('textarea',{class:'input',maxLength:8000});
      const chats=[...H.state.convs.values()].filter(c=>!c.archived && c.origin==='user' && H.projectsLogic.samePath(c.project,project.path));
      const rows=[back,button('刷新',()=>showBunny(session,items)),field('工作空间名称',name),field('背景与交接约定',context),
        change('新建空间','create',()=>({name:name.value,context:context.value}))];
      const labels={pending:'待启动',running:'正在处理',review:'待复核',failed:'失败',unconfirmed:'结果待核对'};
      for(const space of spaces) {
        rows.push(h('h4',{text:space.name}),meta(space.context));
        if(items.length && space.audience==='user') {
          const item=h('select',{class:'input'},items.map(i=>h('option',{value:i.id,text:i.title})));
          rows.push(field('选择已批准的事项',item),change('分派到当前会话','assign',()=>({spaceId:space.id,itemId:item.value})));
        }
        for(const a of assignments.filter(a=>a.spaceId===space.id)){
          rows.push(meta(a.title+' · '+(a.stale?'事项已修订':labels[a.status])));
          if(a.conversationId===conversationId && !a.stale && a.status!=='running'){
            rows.push(change('后台只读执行','run',()=>({assignmentId:a.id})));
            const targets=chats.filter(c=>c.id!==conversationId);
            if(targets.length){
              const dest=h('select',{class:'input'},targets.map(c=>h('option',{value:c.id,text:c.title})));
              rows.push(field('同项目接收会话',dest),change('交接','handoff',()=>({assignmentId:a.id,toConversationId:dest.value})));
            }
          }
          for(const art of artifacts.filter(x=>x.assignmentId===a.id)) {
            rows.push(h('details',{},h('summary',{text:'查看产物'}),h('pre',{text:art.text}),
              button('回到产出轮',()=>{dialog.close();H.automation.showChat();void H.actions.open(art.conversationId,{turnId:art.turnId});})));
          }
        }
      }
      screen(session,'Bot 工作空间与产物',...rows);
    }catch(error){if(current(session,version)) screen(session,'Bot 工作空间与产物',back,meta(error.message));}
  }

  /** Derive a path solely from the item ID returned by the scoped service. */
  function itemPath(itemId) {
    return '/items/' + encodeURIComponent(itemId);
  }

  /** Consume the service's acceptanceState; older payloads without it must never read as verified. */
  function taskState(task, receipt) {
    if (task.acceptanceState === 'pending' || task.acceptanceState === 'accepted' ||
      task.acceptanceState === 'outdated' || task.acceptanceState === 'unverified' ||
      task.acceptanceState === 'uncertified') return task.acceptanceState;
    if (!task.accepted) return 'pending';
    return 'unverified';
  }

  const stateLabels = {
    pending: '待验收',
    accepted: '已验收（宿主证据）',
    outdated: '证据已过期（内容或修订已变更，需重新验收）',
    unverified: '待核（证据未经宿主验证）',
    uncertified: '待核（检查运行未提供有效测试证据）',
  };

  /** Keep only host-provided runs that belong to this exact task and approved revision. */
  function usableRuns(checkRuns, item, task) {
    if (!Array.isArray(checkRuns)) return [];
    return checkRuns.filter(run => run && typeof run.runId === 'string' && run.runId &&
      run.taskId === task.id && run.itemRevision === item.revision);
  }

  /** Open item details and expose only the actions available for its current state. */
  function loadDetail(session, itemId) {
    const back = button('返回事项列表', () => loadList(session));
    return load(session, { title: '事项详情', path: itemPath(itemId), back, receive({ item, acceptances, checkRuns, configuredChecks }) {
      if (item.projectId !== session.project.id || item.id !== itemId) throw new Error('事项详情的项目或目标不匹配');
      const originals = item.tasks.filter(task => task.kind === 'task');
      const receipts = Array.isArray(acceptances) ? acceptances : [];
      const pending = originals.some(task => taskState(task, receipts.find(receipt => receipt.taskId === task.id)) !== 'accepted');
      const open = !item.archivedAt && item.status === 'open';
      const close = button('关闭事项', () => previewItemAction(session, close, item, 'close'), { disabled: pending });
      const archive = button('归档事项', () => previewItemAction(session, archive, item, 'archive'));
      screen(session, item.title,
        meta(item.archivedAt ? '已归档' : item.status === 'closed' ? '已关闭' : '进行中'),
        open && pending ? meta('逐条登记验收后才能关闭。') : null,
        controls(back, open ? button('修订事项', () => edit(session, item)) : null, open ? close : null,
          item.archivedAt ? null : archive),
        ...originals.map(task => taskCard(session, item, task,
          receipts.find(receipt => receipt.taskId === task.id), checkRuns, configuredChecks, open)));
    } });
  }

  /** Render one original task with its checks, receipt provenance and host-issued runs. */
  function taskCard(session, item, task, receipt, checkRuns, configuredChecks, open) {
    const checks = item.tasks.filter(check => check.kind === 'check' && check.taskId === task.id);
    const state = taskState(task, receipt);
    const runs = usableRuns(checkRuns, item, task);
    const passed = runs.filter(run => run.status === 'passed');
    const source = receipt?.source;
    const evidence = source ? button('查看证据轮次', () => perform(session, evidence, version => openEvidence(session, version, source))) : null;
    const receiptInfo = receipt ? (receipt.provenance === 'host-check-run' && typeof receipt.runId === 'string'
      ? meta(`宿主检查运行：${receipt.runId}`)
      : meta('旧回执：证据未经宿主验证，待核。')) : null;
    const runInfo = runs.length ? h('ul', {}, runs.map(run => h('li', {
      text: `宿主运行 ${run.runId} · ${run.status === 'passed' ? '通过' : run.status === 'failed' ? '失败' : run.status === 'expired' ? '已过期' : '未认证'}` +
        (run.finishedAt ? ` · ${new Date(run.finishedAt).toLocaleString()}` : ''),
    }))) : null;
    return h('article', { class: 'automation-record' },
      h('strong', { text: task.originalText }),
      meta(task.doneWhen),
      task.requirementId ? meta(`关联需求 ${task.requirementId} · v${task.requirementRevision}${task.requirementOutdated ? ' · 需求已变更，请修订事项' : ''}`) : null,
      h('p', { text: stateLabels[state] }),
      checks.length ? h('ul', {}, checks.map(check => {
        const label = h('span', { text: `${check.originalText} · ${check.doneWhen}` });
        if (!open || task.requirementOutdated || !Array.isArray(configuredChecks) || !configuredChecks.includes(check.id)) return h('li', {}, label);
        const launch = button('运行宿主检查', () => perform(session, launch, async version => {
          const target = itemPath(item.id) + '/tasks/' + encodeURIComponent(task.id) +
            '/checks/' + encodeURIComponent(check.id) + '/run';
          await request(session, target, { expectedRevision: item.revision });
          if (current(session, version)) await loadDetail(session, item.id);
        }));
        return h('li', {}, label, ' ', launch);
      })) : meta('尚未关联检查任务'),
      receiptInfo, runInfo,
      controls(evidence, state !== 'accepted' && !task.requirementOutdated && open && checks.length
        ? button('登记验收', () => accept(session, item, task, runs, passed)) : null));
  }

  /** Reopen the same project's actual persisted chat round through normal Workbench navigation. */
  async function openEvidence(session, version, source) {
    const { conversationId, turnId } = source;
    let conversation = H.state.convs.get(conversationId);
    if (!conversation) ({ conversation } = await H.api.conversation(conversationId));
    if (!current(session, version)) return;
    if (conversation?.id !== conversationId || !H.projectsLogic.samePath(conversation.project, session.project.path)) {
      throw new Error('证据会话已移出当前项目');
    }
    H.state.convs.set(conversationId, conversation);
    dialog.close();
    await H.actions.open(conversationId, { turnId });
  }

  /** Register acceptance only against a host-issued passed run for this task and revision. */
  function accept(session, item, task, runs, passed) {
    const back = button('返回事项详情', () => loadDetail(session, item.id));
    if (!passed.length) {
      screen(session, '登记验收', meta(task.originalText), meta(task.doneWhen),
        meta('无可用宿主证据：需要宿主针对当前修订签发并通过检查运行后才能登记验收。'),
        runs.length ? h('ul', {}, runs.map(run => h('li', {
          text: `宿主运行 ${run.runId} · ${run.status === 'failed' ? '失败' : '已过期'}，不可用于验收`,
        }))) : null,
        controls(back, button('刷新证据', () => loadDetail(session, item.id))));
      return;
    }
    const run = h('select', { required: true, 'data-native': true },
      h('option', { value: '', text: '选择宿主检查运行', disabled: true, selected: true }),
      passed.map(candidate => h('option', { value: candidate.runId,
        text: `宿主运行 ${candidate.runId} · 通过 · ${new Date(candidate.finishedAt).toLocaleString()}` })));
    const submit = button('确认登记验收', null, { type: 'submit', class: 'btn primary' });
    const form = h('form', { onsubmit: event => {
      event.preventDefault();
      const selected = passed.find(candidate => candidate.runId === run.value);
      if (!selected) return;
      void perform(session, submit, async version => {
        await request(session, itemPath(item.id) + '/tasks/' + encodeURIComponent(task.id) + '/accept',
          { expectedRevision: item.revision, runId: selected.runId });
        if (current(session, version)) await loadDetail(session, item.id);
      });
    } }, field('宿主检查运行', run), controls(back, submit));
    screen(session, '登记验收', meta(task.originalText), meta(task.doneWhen),
      meta(`将按当前修订 ${item.revision} 提交所选宿主运行。`), form);
  }

  /** Edit task wording and capture a stable request ID for exact network retries. */
  function edit(session, item) {
    const caption = item ? '修订事项' : '新建事项';
    const title = h('input', { required: true, value: item?.title ?? '' });
    const taskList = h('div');
    const inputs = [];
    let taskCount = 0;
    let lastChange, requestId;
    const selection = new Map();
    const conversation = H.state.currentId;
    const ledger = conversation && H.api.ledger ? H.api.ledger(conversation).then(({ items }) =>
      items.filter(row => !row.kind && row.status !== 'dropped-by-user')).catch(() => null) : null;

    /** Persist the revision shown at selection time, never a later refresh of the same ID. */
    function linkField(row, task, existing) {
      if (!ledger) return;
      const select = h('select', { disabled: true }, h('option', { value: '', text: existing ? '保留原关联' : '暂不关联' }));
      row.append(field('关联当前会话需求', select));
      ledger.then(items => {
        if (!current(session) || H.state.currentId !== conversation) return;
        if (!items) { row.append(meta('无法加载需求，请重新打开事项后重试。')); return; }
        const options = items.filter(item => !task.requirementId ||
          (task.requirementId === item.id && task.requirementRevision !== item.revision));
        for (const item of options) select.append(h('option', { value: item.id, text: `v${item.revision} · ${item.text}` }));
        select.disabled = !options.length;
        selection.set(task.id, { existing, select, options });
      });
    }

    /** Add a required text pair for an original task or a check linked to that task. */
    function words(destination, task) {
      const check = task.kind === 'check';
      const originalText = h('textarea', { required: true, rows: 2 });
      const doneWhen = h('input', { required: true });
      destination.append(field(check ? '检查原话' : '任务原话', originalText),
        field(check ? '检查完成条件' : '完成条件', doneWhen));
      inputs.push({ task, originalText, doneWhen });
      return originalText;
    }

    /** Add check inputs with the exact task identity captured by this row. */
    function checkButton(destination, taskId) {
      const add = button('添加对应检查', () => {
        add.remove();
        words(destination, { kind: 'check', id: crypto.randomUUID(), taskId }).focus();
      });
      destination.append(add);
    }

    /** Append a draft original task that can carry its own linked check. */
    function addTask(focus) {
      const task = { kind: 'task', id: crypto.randomUUID() };
      const row = h('fieldset', { class: 'automation-record' }, h('legend', { text: `原任务 ${++taskCount}` }));
      taskList.append(row);
      const input = words(row, task);
      linkField(row, task, false);
      checkButton(row, task.id);
      if (focus) input.focus();
    }

    if (item) {
      for (const task of item.tasks.filter(task => task.kind === 'task' && !task.accepted)) {
        const row = h('fieldset', { class: 'automation-record' }, h('legend', { text: `原任务 · ${task.originalText}` }));
        taskList.append(row);
        linkField(row, task, true);
        checkButton(row, task.id);
      }
    } else addTask(false);

    const submit = button('预览变更', null, { type: 'submit', class: 'btn primary' });
    const back = button(item ? '返回事项详情' : '返回事项列表', () => item ? loadDetail(session, item.id) : loadList(session));
    const form = h('form', { onsubmit: event => {
      event.preventDefault();
      const tasks = inputs.map(({ task, originalText, doneWhen }) => ({ ...task, originalText: originalText.value, doneWhen: doneWhen.value }));
      const linkRequirements = [];
      for (const [taskId, { existing, select, options }] of selection) {
        const spec = options.find(option => option.id === select.value);
        if (!spec) continue;
        if (conversation !== H.state.currentId) { status.textContent = '会话已切换，请重新打开事项。'; return; }
        const link = { requirementId: spec.id, requirementRevision: spec.revision };
        if (existing) linkRequirements.push({ taskId, ...link });
        else Object.assign(tasks.find(task => task.id === taskId), link);
      }
      const change = item ? { kind: 'revise', itemId: item.id,
        ...(linkRequirements.length ? { linkRequirements } : {}),
        ...(title.value !== item.title ? { title: title.value } : {}), ...(tasks.length ? { addTasks: tasks } : {}) } :
        { kind: 'create', title: title.value, tasks };
      const encoded = JSON.stringify(change);
      if (encoded !== lastChange) {
        lastChange = encoded;
        requestId = crypto.randomUUID();
      }
      void propose(session, submit, { requestId, expectedRevision: item?.revision ?? 0, change }, item, showEditor, '返回编辑');
    } }, field('事项标题', title), taskList, controls(button('添加原任务', () => addTask(true)), back, submit));

    /** Reattach the existing form so preview and retry preserve the operator's inputs. */
    function showEditor() {
      screen(session, caption, form);
      title.focus();
    }

    showEditor();
  }

  /** Preview a change to the item's state against the currently displayed revision. */
  function previewItemAction(session, control, item, kind) {
    control.dataset.requestId ||= crypto.randomUUID();
    return propose(session, control,
      { requestId: control.dataset.requestId, expectedRevision: item.revision, change: { kind, itemId: item.id } },
      item, () => loadDetail(session, item.id), '返回事项详情');
  }

  /** Persist a pending revision without applying it, then show the stored terms of the change. */
  function propose(session, control, input, item, goBack, backCaption) {
    return perform(session, control, async version => {
      const proposal = await request(session, '/revisions', input);
      if (!current(session, version)) return;
      if (proposal.projectId !== session.project.id || proposal.requestId !== input.requestId) throw new Error('事项预览的范围不匹配');
      if (proposal.status === 'applied') return loadDetail(session, proposal.itemId);
      confirm(session, proposal, item, goBack, backCaption);
    });
  }

  /** Submit approval only from the dedicated confirmation button on the pending revision. */
  function confirm(session, proposal, item, goBack, backCaption) {
    const change = proposal.change;
    const caption = captions[change.kind];
    const description = change.kind === 'archive' ? '归档后仍可从已归档列表查看历史记录。' :
      change.kind === 'close' ? '关闭后保留此事项的任务和验收记录。' : '确认后才保存这项变更。';
    const tasks = change.tasks ?? change.addTasks ?? [];
    const allTasks = [...(item?.tasks ?? []), ...tasks];
    const back = button(backCaption, goBack);
    const approve = button(`确认${caption}`, event => {
      if (!event.isTrusted) return;
      void perform(session, approve, async version => {
        back.disabled = true;
        try {
          const result = await request(session, '/revisions/' + encodeURIComponent(proposal.requestId) + '/approve', { confirmed: true });
          if (!current(session, version)) return;
          if (result.projectId !== session.project.id || result.requestId !== proposal.requestId || result.itemId !== proposal.itemId) {
            throw new Error('事项确认的范围不匹配');
          }
          if (change.kind === 'archive') await loadList(session);
          else await loadDetail(session, result.itemId);
        } finally {
          back.disabled = false;
        }
      });
    }, { class: 'btn primary' });
    screen(session, `预览${caption}`, meta(change.title ?? item.title),
      proposal.expectedRevision ? meta(`当前修订 ${proposal.expectedRevision}`) : null,
      item && change.title && item.title !== change.title ? meta(`原名称：${item.title}`) : null,
      tasks.length ? h('ul', {}, tasks.map(task => h('li', { text: task.kind === 'check'
        ? `检查「${allTasks.find(original => original.id === task.taskId)?.originalText ?? ''}」：${task.originalText} · ${task.doneWhen}`
        : `${task.originalText} · ${task.doneWhen}` }))) : null,
      ...[...tasks.filter(task => task.requirementId), ...(change.linkRequirements ?? [])].map(link =>
        meta(`${allTasks.find(task => task.id === (link.taskId || link.id))?.originalText} → 需求 ${link.requirementId} v${link.requirementRevision}`)),
      meta(description), controls(back, approve));
    back.focus();
  }
})();
