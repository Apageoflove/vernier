/* Assistant mode commands, sidebar groups and read-only turn data for the Svelte views. */
(() => {
  'use strict';
  const H = window.H = window.H || {};

  /* ---------- pure rules (also loaded by tests without a DOM) ---------- */
  const originOf = c => String((c && c.origin) || 'user');
  const logic = {
    /** Assistant mode lists in-app assistant chats, the digest and IM bot chats; everything else is coding. */
    isAssistant: c => { const o = originOf(c); return o.startsWith('assistant') || o.startsWith('bot:'); },
    isMirror: c => originOf(c).startsWith('bot:'),
    channel(c) {
      const o = originOf(c);
      if (o.startsWith('bot:telegram:')) return 'Telegram';
      if (o.startsWith('bot:feishu:')) return '飞书';
      if (o.startsWith('bot:')) return '机器人';
      if (o === 'assistant:digest') return '简报';
      if (o.startsWith('assistant:watch:')) return '关注任务';
      return '';
    },
    /** Sidebar groups for assistant mode, newest first; archived conversations are left out. */
    groups(convs, query = '') {
      const q = String(query).toLowerCase();
      const list = [...convs].filter(c => logic.isAssistant(c) && !c.archived && (!q || String(c.title || '').toLowerCase().includes(q)))
        .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
      return [
        { key: 'a:chats', label: '助手对话', items: list.filter(c => originOf(c) === 'assistant:app') },
        { key: 'a:digest', label: '每日简报', items: list.filter(c => originOf(c) === 'assistant:digest') },
        { key: 'a:watch', label: '关注任务', items: list.filter(c => originOf(c).startsWith('assistant:watch:')) },
        { key: 'a:channels', label: '消息渠道', items: list.filter(c => logic.isMirror(c)) },
      ].filter(g => g.items.length);
    },
    /** Why the composer is locked for this conversation ('' when it is not). */
    lockedReason(c) {
      if (originOf(c).startsWith('automation:')) return '这是自动化运行记录，请在自动化工作台查看或审批。';
      if (originOf(c).startsWith('assistant:watch:')) return '关注任务的运行记录。可在中台查看或停用任务。';
      if (!c || !logic.isMirror(c)) return '';
      const ch = logic.channel(c);
      return `这是${ch}对话的记录，请在${ch}里继续回复。`;
    },
    /** Successful memory tool calls of a turn. */
    memoryUpdates(turn) {
      return (turn?.blocks || []).flatMap(b => {
        if (b.kind !== 'tool' || b.name !== 'memory' || b.status !== 'done' || /^已存在/.test(b.result)) return [];
        const a = b.args || {};
        const pending = /记忆建议待审批|Saved a memory proposal/.test(b.result);
        return [{ target: a.target === 'memory' ? 'memory' : 'user', action: String(a.action || ''), text: String(a.text || a.old_text || ''), ...(pending ? {pending:true} : {}) }];
      });
    },
    /** Coding drafts proposed in a turn. */
    handoffs(turn) {
      return (turn?.blocks || []).filter(b => b.kind === 'tool' && b.name === 'open_in_coding' && b.status === 'done' && b.args && typeof b.args.prompt === 'string')
        .map(b => ({ id: b.id, prompt: b.args.prompt, project: typeof b.args.project === 'string' ? b.args.project : '', conversationId: typeof b.args.conversationId === 'string' ? b.args.conversationId : '' }));
    },
  };
  H.assistantLogic = logic;
  if (typeof document === 'undefined' || !H.h) return;

  /* ---------- mode ---------- */
  const h = H.h, S = H.state;
  const KEY = 'zh.v2.mode';
  let mode = localStorage.getItem(KEY) === 'assistant' ? 'assistant' : 'coding';
  let info = null;

  const active = () => mode === 'assistant';
  let link,manager,revision=0;
  function openWatches(){
    const button=(text,fn)=>h('button',{type:'button',class:'btn',text,onclick:async e=>{
      const target=e.currentTarget;
      if(target.disabled)return;
      target.disabled=true;
      try{await fn();}catch(e){status.textContent=e.message;}finally{target.disabled=false;}
    }});
    const list=h('div',{class:'watch-list'}),log=h('pre',{class:'watch-log','aria-live':'polite'});
    const status=h('p',{role:'status'});
    const input=(label,placeholder)=>h('input',{class:'input',placeholder,'aria-label':label});
    const name=input('Bot 名称','例如 · 产品动态'),urls=h('textarea',{class:'input',rows:3,'aria-label':'抓取来源',placeholder:'每行一个网页、RSS 或 Atom URL'});
    const keys=input('关键词','逗号分隔，留空看全部');
    const minutes=h('input',{type:'number',min:5,max:1440,value:60,class:'input','aria-label':'间隔分钟'});
    const time=h('input',{type:'time',value:'09:00',class:'input','aria-label':'每日时间',hidden:true});
    const type=h('select',{class:'input','aria-label':'运行频率',onchange:frequency},h('option',{value:'interval',text:'间隔（分钟）'}),h('option',{value:'daily',text:'每天'}));
    const form=h('div',{class:'watch-form'}),dialog=h('dialog',{class:'watch-panel','aria-label':'管理 Bot'});
    const save=button('创建 Bot',submit);
    let editing='',serial=0;
    function frequency(){time.hidden=type.value!=='daily';minutes.hidden=!time.hidden;}
    function edit(job){
      editing=job?.id||'';name.value=job?.name||'';keys.value=job?.webWatch.keywords.join('，')||'';
      urls.value=job?.webWatch.sources.join('\n')||'';type.value=job?.schedule.type==='daily'?'daily':'interval';
      time.value=job?.schedule.time||'09:00';minutes.value=job?.schedule.everyMinutes||60;
      frequency();save.textContent=editing?'保存修改':'创建 Bot';name.focus();
    }
    async function submit(){
      const lines=s=>s.split(/[,，\n]/).map(k=>k.trim()).filter(Boolean);
      const schedule=time.hidden?{type:'interval',everyMinutes:Number(minutes.value)}:{type:'daily',time:time.value};
      await H.api.manageWatch({action:'save',id:editing,name:name.value,prompt:'本地抓取简报',sources:urls.value.split(/\n/).map(v=>v.trim()).filter(Boolean),
        keywords:lines(keys.value),schedule,timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone});
      status.textContent=editing?'修改已保存':'已创建 · 可以立即试跑';edit();await load();
    }
    async function logs(job,run=false){
      const ticket=++serial;
      const deadline=Date.now()+30000;
      const prior=run?(await H.api.manageWatch({action:'logs',id:job.id}))[0]?.id:null;
      if(run){log.textContent='正在试跑 '+job.name+'…';await H.api.runCron(job.id);}
      do{
        const rows=await H.api.manageWatch({action:'logs',id:job.id});
        if(!dialog.open||ticket!==serial)return;
        log.textContent=job.name+' · 运行日志\n'+(rows.map(r=>new Date(r.scheduledFor).toLocaleString()+' · '+r.status+'\n'+(r.text||r.error||'')).join('\n')||'暂无记录');
        if(!run||rows.length&&rows[0].id!==prior&&!['running','queued'].includes(rows[0].status))break;
        await new Promise(r=>setTimeout(r,600));
      }while(dialog.open&&ticket===serial&&Date.now()<deadline);
      if(dialog.open)await load();
    }
    async function load(){
      const jobs=(await H.api.cron()).jobs.filter(j=>j.assistantWatch);
      list.replaceChildren(...jobs.map(job=>h('section',{class:'watch-row'},
        h('strong',{text:job.name}),h('span',{text:!job.enabled?'已停用':job.nextRunAt?'下次 '+new Date(job.nextRunAt).toLocaleString():'无后续计划'}),
        h('div',{class:'market-actions'},button(job.enabled?'停用':'启用',async()=>{await H.api.saveCron({id:job.id,enabled:!job.enabled});await load();}),
        !!job.webWatch&&button('编辑',()=>edit(job)),button('立即试跑',()=>logs(job,true)),button('运行日志',()=>logs(job)),
        button('删除',async()=>{if(!await H.confirm({title:'删除关注任务',body:job.name+' 及运行日志将被删除，简报会话仍会保留。',ok:'删除',danger:true}))return;
          await H.api.deleteCron(job.id);serial++;log.textContent='';if(editing===job.id)edit();await load();})))));
      if(!jobs.length)list.textContent='暂无关注任务';
    }
    form.append(name,urls,keys,h('div',{class:'market-actions'},type,minutes,time,save,button('清空',()=>edit())));
    dialog.append(h('div',{class:'market-actions'},h('h2',{text:'管理 Bot'}),button('关闭',()=>dialog.close())),
      h('p',{text:'网页、RSS 和 Atom · 仅在 VERNIER 运行时按本地时区调度，结果保存在本机。'}),form,status,list,log);
    document.body.append(dialog);dialog.addEventListener('close',()=>{serial++;dialog.remove();},{once:true});dialog.showModal();
    void load().catch(e=>status.textContent=e.message);
  }
  function channel(status){
    if(!link||!active())return;
    const states={online:'在线',off:'未启动',connected:'在线',connecting:'连接中',running:'运行中',disabled:'已关闭',disconnected:'已断开',error:'连接异常',stopped:'已停止',retrying:'重连中'};
    const rows=status?.channels||[];
    const current=H.current();
    const im=logic.isMirror(current);
    const summary=rows.map(row=>(row.kind==='telegram'?'Telegram':row.kind==='feishu'?'飞书':row.kind)+' · '+(states[row.state]||row.state)).join('　');
    link.dataset.error=String(rows.some(c=>c.state==='error'));
    link.textContent='Bunny  /  '+(im?logic.channel(current)+' 只读镜像': '本机对话')+'   ·   '+(summary||(status?.enabled===false?'IM 未启用':status?'暂无通道':'状态待核对'));
    link.title=link.textContent+'　查看通道设置';
  }
  async function refreshChannel(){
    const ticket=++revision;
    if(!active()||!link)return;
    try{
      const status=(await H.api.bot()).status;
      if(ticket===revision)channel(status);
    }catch{if(ticket===revision)channel();}
  }
  function paint() {
    document.documentElement.dataset.mode = mode;
    if(manager)manager.hidden=!active();
    if(link){link.hidden=!active();if(active())channel();void refreshChannel();}
    for (const b of document.querySelectorAll('#mode-switch [data-mode]')) {
      const on = b.dataset.mode === mode;
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on ? 0 : -1;
    }
    const label = document.querySelector('#btn-new span:not([data-icon])');
    if (label) label.textContent = 'New Thread';
    const search = document.getElementById('search');
    if (search) search.placeholder = 'Search';
  }
  /** Switch modes; unless `keep`, a conversation of the other mode is closed and a new draft starts. */
  function setMode(next, { keep = false } = {}) {
    if (next !== 'assistant' && next !== 'coding') return;
    if (next === mode) return;
    mode = next;
    localStorage.setItem(KEY, mode);
    paint();
    const c = H.current();
    if (!keep && (!c || logic.isAssistant(c) !== active())) H.actions.newChat();
    H.sidebar.render();
    H.composer.sync();
  }
  /** Opening a conversation from the other mode (search, notification) follows it there. */
  function follow(c) { if (c && logic.isAssistant(c) !== active()) setMode(logic.isAssistant(c) ? 'assistant' : 'coding', { keep: true }); }

  async function refresh() {
    try { info = await H.api.assistant(); } catch { info = null; }
    return info;
  }

  function init() {
    const parent=document.querySelector('.topbar-title');
    if(parent&&H.api?.bot){
      link=h('button',{type:'button',class:'bunny-channel',hidden:true,onclick:()=>H.settings.open('bot')});
      manager=h('button',{type:'button',class:'btn sm',hidden:true,text:'管理 Bot',onclick:openWatches});
      parent.append(link,manager);
      window.addEventListener('harness:current-conversation',refreshChannel);
      window.addEventListener('harness:event',e=>{if(e.detail?.type==='bot'){revision++;channel(e.detail.status);}});
    }
    paint();
    const switcher = document.getElementById('mode-switch');
    const buttons = [...switcher.querySelectorAll('[role=radio]')];
    for (const button of buttons) button.addEventListener('click', () => setMode(button.dataset.mode));
    switcher.addEventListener('keydown', event => {
      if (!buttons.includes(event.target) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const key = event.key;
      let target;
      if (key === 'Home') target = buttons[0];
      else if (key === 'End') target = buttons[1];
      else if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(key)) target = buttons.find(button => button !== event.target);
      if (!target) return;
      event.preventDefault();
      setMode(target.dataset.mode);
      if (target.getClientRects().length) target.focus();
    });
    document.addEventListener('keydown', e => {
      if (!e.ctrlKey || e.altKey || e.shiftKey || e.metaKey || (e.key !== '1' && e.key !== '2')) return;
      e.preventDefault();
      setMode(e.key === '1' ? 'coding' : 'assistant');
    });
    void refresh();

  }

  async function create() {
    const body = {};
    if (S.draft.modelId) body.modelId = S.draft.modelId;
    return H.api.createAssistant(body);
  }

  /* ---------- sidebar ---------- */
  function listView({ item, groupEl, query }) {
    const groups = logic.groups(S.convs.values(), query);
    if (!groups.length) return [h('p', { class: 'list-empty', text: query ? '没有匹配的助手对话' : '还没有助手对话。直接在下方输入，比如“我今天在编程这边做了什么？”' })];
    return groups.map(g => groupEl(g.key, g.label, '', g.items.map(c => {
      const el = item(c);
      const ch = logic.channel(c);
      if (ch && logic.isMirror(c)) el.querySelector('.conv-tag')?.replaceChildren(ch);
      return el;
    })));
  }

  H.assistant = { get info() { return info; }, init, active, setMode, follow, create, listView, refresh, lockedReason: logic.lockedReason, isAssistant: logic.isAssistant,
    placeholder: () => (active() ? '问助手，比如“我今天在编程这边做了什么？”' : '') };
})();
