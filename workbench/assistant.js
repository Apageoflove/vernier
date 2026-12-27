/* Assistant mode commands, sidebar groups and read-only turn data for the Svelte views. */
(() => {
  'use strict';
  const H = window.H = window.H || {};

  /* ---------- pure rules (also loaded by tests without a DOM) ---------- */
  const originOf = c => String((c && c.origin) || 'user');
  const logic = {
    attention(block){
      return block.kind==='approval'?block.decision==='pending':block.kind==='subagent'&&
        (['failed','killed'].includes(block.status)||['ISSUES','BLOCKED','FAIL'].includes(block.verdict));
    },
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
    link.textContent=(im?logic.channel(current)+' 只读镜像': '本机对话')+'   ·   '+(summary||(status?.enabled===false?'IM 未启用':status?'暂无通道':'状态待核对'));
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
      const on = b.dataset.mode === (H.botDock?.open()?'assistant':mode);
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on ? 0 : -1;
    }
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

  /** Bot has its own draft, recipient and read cursor. Selecting it never switches the coding session. */
  function installDock(){
    const panel=document.getElementById('panel');
    if(!panel)return;
    let id='',serial=0,loading=false,previous=false,timer=0,blocked=false;
    const drafts=new Map();
    const t=(zh,en)=>document.documentElement.lang==='en'?en:zh;
    const dock=h('section',{id:'bot-dock',hidden:true,'aria-label':'Bot'});
    const heading=h('strong',{text:'Bot'}),note=h('span',{class:'bot-channel'});
    const views=h('div',{class:'bot-controls'});
    const tasks=h('details',{class:'bot-tasks'}),summary=h('summary'),activity=h('div');
    tasks.append(summary,activity);
    let baseModel='', ready=false, missing=false, chatKey='', modelKey='', rendered='', opening=0;
    const requests=new Map();
    const select=h('select',{class:'input','data-native':'',id:'bot-recipient'});
    const model=h('select',{class:'input','data-native':'',id:'bot-model'});
    const modelLabel=h('span',{class:'bot-model-label'});
    const feed=h('div',{class:'bot-feed',tabindex:0,role:'log','aria-live':'polite'});
    const status=h('p',{class:'bot-status',role:'status'});
    const notice=h('p',{class:'bot-alert',role:'status'});
    const input=h('textarea',{class:'input',rows:2,id:'bot-message',maxlength:8192});
    const button=(fn,props={})=>h('button',{type:'button',class:'bot-action',onclick:fn,...props});
    const icon=(fn,name,props={})=>{const b=button(fn,props);b.append(H.icon(name));return b;};
    const create=icon(()=>choose(''),'plus',{id:'bot-new'});
    const close=icon(()=>hide(true),'x'),manage=button(openWatches),settings=icon(()=>H.settings.open('bot'),'settings',{'data-action':'bot-access'});
    const spaces=button(()=>H.projectItems?.open()),full=icon(()=>{
      if(loading)return;
      hide(true);
      if(id)void H.actions.open(id);else setMode('assistant');
    },'external',{id:'bot-expand'});
    const stop=button(async()=>{const target=id;if(target&&S.convs.get(target)?.origin==='assistant:app'){
      try{await H.api.abort(target);schedule();}catch{if(id===target)notice.textContent=t('停止失败，请查看会话','Could not stop. Check the chat.');}
    }}),send=icon(submit,'arrow-up',{class:'bot-submit',id:'bot-send'});
    const remember=button(()=>saveModel(true),{id:'bot-default'});
    const modelRow=h('div',{class:'bot-model-row'},modelLabel,model,remember);
    const compose=h('div',{class:'bot-compose'},input,h('div',{class:'bot-compose-bar'},modelRow,stop,send));
    const brief=button(()=>{showBrief=!showBrief;displayBrief();},{id:'bot-brief'});
    const bulletin=h('div',{class:'bot-bulletin',hidden:true,tabindex:0});
    let showBrief=false,briefKey='';
    const chips=h('div',{class:'bot-shortcuts'},brief,manage,spaces);
    views.append(H.icon('message'),select,create);
    dock.append(h('div',{class:'bot-title'},H.icon('bot'),heading,note,settings,full,close),views,chips,tasks,bulletin,feed,status,notice,compose);
    panel.append(dock);
    function label(element,name){element.title=name;element.setAttribute('aria-label',name);}
    function labels(){
      label(create,t('新建 Bot 对话','New Bot chat'));
      label(close,t('关闭 Bot 侧栏','Close Bot sidebar'));
      label(settings,t('频道与权限','Channels and access'));
      label(full,t('完整对话','Full chat'));
      label(send,t('发送给 Bot（Ctrl + Enter）','Send to Bot (Ctrl + Enter)'));
      brief.textContent=t('简报','Brief');
      manage.replaceChildren(H.icon('calendar'),t('关注任务','Watches'));
      spaces.replaceChildren(H.icon('folder'),t('项目事项','Project tasks'));spaces.hidden=!H.projectItems;
      label(select,t('Bot 会话','Bot chats'));
      label(model,t('Bot 主模型','Bot primary model'));
      for(const el of [model,select])el.parentElement.querySelector('.h-select-btn')?.setAttribute('aria-label',el.title);
      input.placeholder=t('发消息给 Bot…','Message Bot…');
      input.setAttribute('aria-label',t('Bot 消息','Bot message'));
      stop.textContent=t('停止','Stop');
      remember.textContent=t('设为默认','Set default');
      modelLabel.textContent=id?t('本次对话','This chat'):t('主模型','Model');
      modelLabel.title=id?t('只切换当前 Bot 对话','Only changes this Bot chat'):t('新 Bot 对话默认使用此模型','Default for new Bot chats');
    }
    function sync(){
      const current=S.convs.get(id);
      const writable=!id||current?.origin==='assistant:app'&&!current.archived;
      if(select.disabled!==loading)select.disabled=loading;
      full.disabled=loading;create.disabled=loading;
      input.disabled=loading||!writable;
      const locked=loading||blocked||!ready||!writable;
      if(model.disabled!==locked)model.disabled=locked;
      remember.hidden=!id||!writable||model.value===baseModel||missing;
      remember.disabled=model.disabled;
      send.disabled=input.disabled||blocked||missing||!ready||!input.value.trim();
      stop.hidden=!id||!blocked||!writable;
      modelRow.hidden=!writable;
      compose.classList.toggle('readonly',!writable);
    }
    function choices(){
      const groups=logic.groups(S.convs.values());
      const key=JSON.stringify([document.documentElement.lang,groups.map(g=>[g.label,g.items.map(c=>[c.id,c.title])])]);
      // Keep the search query, highlight and focus during streaming updates.
      if(key!==chatKey){
        chatKey=key;
        const options=[h('option',{value:'',text:t('新建 Bot 对话','New Bot chat')})];
        for(const g of groups){
          const group=h('optgroup',{label:H.locale?.text(g.label)||g.label});
          for(const c of g.items)group.append(h('option',{value:c.id,text:c.title||logic.channel(c)||'Bot'}));
          options.push(group);
        }
        select.replaceChildren(...options);
      }
      if(select.value!==id)select.value=id;
      const selected=id?(S.convs.get(id)?.modelId||''):baseModel;
      const models=S.models||[];
      missing=!!selected&&!models.some(m=>m.id===selected);
      const signature=JSON.stringify([document.documentElement.lang,models.map(m=>[m.id,m.label]),missing&&selected]);
      if(signature!==modelKey){
        modelKey=signature;
        model.replaceChildren(h('option',{value:'',text:t('系统默认','System default')}));
        if(missing)model.append(h('option',{disabled:true,value:selected,text:t('不可用 · ','Unavailable · ')+selected}));
        for(const m of models)model.append(h('option',{value:m.id,text:m.label&&m.label!==m.id?m.label+' · '+m.id:m.id}));
      }
      if(model.value!==selected)model.value=selected;
      const unavailable=t('原模型不可用，请重新选择。','The selected model is unavailable. Choose another.');
      if(missing)notice.textContent=unavailable;
      else if(notice.textContent===unavailable)notice.textContent='';
    }
    async function saveModel(asDefault){
      if(loading||model.disabled)return;
      const target=id,value=model.value,current=S.convs.get(target);
      loading=true;notice.textContent='';sync();serial++;
      try{
        if(!target||asDefault){
          const saved=await H.api.saveAssistant({mainModelId:value||null});
          if((saved.settings?.mainModelId||'')!==value)throw Error();
          info=saved;baseModel=value;
          notice.textContent=t('已设为新 Bot 对话的默认模型。','Default saved for new Bot chats.');
        }else{
          if(current?.origin!=='assistant:app'||current.archived)throw Error();
          const saved=await H.api.update(target,{modelId:value||null,expectedRevision:current.revision});
          if(saved.id!==target||saved.origin!=='assistant:app'||(saved.modelId||'')!==value)throw Error();
          S.convs.set(target,saved);
          notice.textContent=t('已切换当前 Bot 对话的模型。','Model changed for this chat.');
        }
      }catch{notice.textContent=t('模型未保存，请刷新后重试。','Model could not be saved. Refresh and try again.');}
      finally{loading=false;choices();sync();schedule();}
    }
    // Read-only projection of the transcript already on screen. Never add its
    // contents to a Bot request, a draft, or the remote channel's memory.
    function displayBrief(){
      const c=H.current(), scope=S.currentId;
      const turns=c&&!logic.isAssistant(c)?S.turns.filter(row=>row.conversationId===scope&&!row.hidden&&!row.withdrawnAt&&!row.undone):[];
      const rows=turns.filter(row=>['done','incomplete'].includes(row.status))
        .map(row=>({row,answer:row.blocks?.findLast(b=>b.kind==='text'&&b.text?.trim())?.text}))
        .filter(item=>item.answer).slice(-3).reverse();
      const watches=logic.groups(S.convs.values()).flatMap(g=>g.items)
        .filter(x=>x.origin==='assistant:digest'||x.origin.startsWith('assistant:watch:'))
        .sort((a,b)=>String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0,3);
      const available=!!(rows.length||watches.length);
      if(!available&&S.currentId&&!id&&!input.value)showBrief=true;
      brief.hidden=!available;
      const open=available&&showBrief;
      brief.setAttribute('aria-pressed',String(open));
      bulletin.hidden=!open;
      feed.hidden=open;
      if(!open){
        briefKey='';bulletin.replaceChildren();
        return;
      }
      const key=JSON.stringify([scope,document.documentElement.lang,c?.sidebarTitle,c?.title,
        rows.map(({row,answer})=>[row.id,row.status,row.assessment,answer.slice(0,4500)]),
        watches.map(w=>[w.id,w.title,w.updatedAt])]);
      if(briefKey===key)return;
      briefKey=key;
      const body=document.createDocumentFragment();
      const clean=text=>text.replace(/!\[[^\]]*\]\([^)]*\)/g,'').replace(/\[([^\]]+)\]\([^)]+\)/g,'$1')
        .replace(/^\s*(?:#{1,6}\s*|[-*•]\s+|\d+[.)、]\s*)/,'').replace(/[*\x60]/g,'').replace(/\s+/g,' ').trim();
      const time=stamp=>Number.isFinite(Date.parse(stamp))?new Date(stamp).toLocaleString(document.documentElement.lang,{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}):'';
      const visit=row=>{if(S.currentId===scope&&H.view.jumpTurn(row.id)&&H.layout.rightOpen()&&window.innerWidth<880)hide(true);};
      if(rows.length){
        const {row,answer}=rows[0];
        const top=h('article',{class:'bot-lead'});
        const topic=c.sidebarTitle||c.title||row.userText;
        top.append(h('div',{class:'bot-kicker'},h('span',{text:t('当前会话','Current chat')}),h('time',{text:time(row.endedAt||row.startedAt)})),
          h('h3',{text:topic,title:topic,'data-user-content':''}));
        const parts=answer.slice(0,4500).replace(/\x60{3}[\s\S]*?(?:\x60{3}|$)/g,'').split(/\n+/).map(clean).filter(x=>x.length>5);
        // A model's closing formula is not acceptance evidence. Surface the
        // actual check and retain concrete caveats ahead of general commentary.
        const facts=parts.filter(line=>!/[：:]$/.test(line)&&!/(?:可以结案|已取得独立证据|^已完成[。！]?$)/.test(line));
        const lead=facts.shift()||parts[0]||clean(answer.slice(0,260));
        const clip=(text,n)=>text.length>n?text.slice(0,n)+'…':text;
        top.append(h('p',{text:clip(lead,214),'data-user-content':''}));
        const unique=[...new Set(facts)].filter(x=>x!==lead);
        const caveat=unique.find(x=>/未(?:验证|动态验证|验收|执行|核实|通过)|尚未|无法确认|not (?:tested|verified|validated)/i.test(x));
        const points=unique.slice(0,3);
        if(caveat&&!points.includes(caveat))points.splice(2,1,caveat);
        if(points.length)top.append(h('ul',{},...points.map(line=>h('li',{text:clip(line,132),'data-user-content':''}))));
        const verdict=row.status==='incomplete'?t('未完成','Incomplete'):
          row.assessment?.verification==='verified'?t('已核验','Verified'):
          row.assessment?.verification==='failed'?t('验收失败','Verification failed'):t('未独立核验','Not independently verified');
        const links=h('div',{class:'bot-citations'},button(()=>visit(row),{text:t('查看原对话','Open source turn')}));
        // Only use links actually cited in the answer. No fetching or URL previews.
        const seen=new Set();
        for(const [,name,address] of answer.slice(0,12000).matchAll(/(?:^|[^!])\[([^\]\n]{1,80})\]\((https?:\/\/[^\s)]+)\)/ig)){
          let url;
          try{url=new URL(address);}catch{continue;}
          if(url.username||url.password||seen.has(url.href))continue;
          seen.add(url.href);
          links.append(h('a',{href:url.href,target:'_blank',rel:'noreferrer noopener',title:url.href,text:clip(name,18)+' ↗','data-user-content':''}));
          if(seen.size===3)break;
        }
        top.querySelector('.bot-kicker span').textContent+=' · '+verdict;
        top.append(links);
        body.append(top);
        if(rows.length>1){
          body.append(h('h4',{text:t('此前讨论','Earlier in this chat')}));
          for(const item of rows.slice(1))body.append(button(()=>visit(item.row),{class:'bot-brief-row',text:clip(clean(item.row.userText||item.answer),68),'data-user-content':''}));
        }
      }
      if(watches.length){
        body.append(h('h4',{text:t('最近的关注与简报','Recent watches and digests')}));
        for(const w of watches)body.append(button(()=>choose(w.id),{class:'bot-brief-row',text:w.title||logic.channel(w),'data-user-content':''}));
      }
      bulletin.replaceChildren(body);
      bulletin.scrollTop=0;
    }
    function welcome(){
      if(rendered==='new:'+document.documentElement.lang)return;
      rendered='new:'+document.documentElement.lang;
      const intro=h('div',{class:'bot-welcome'},H.icon('bot'),h('strong',{text:t('想先聊点什么？','How can I help?')}),
        h('p',{text:t('这里是独立对话，编程草稿不会一起发送。','A separate chat. Your coding draft stays private.')}));
      for(const text of [t('回顾最近的编程进展','Summarize recent coding progress'),t('帮我安排下一步','Help me plan the next step')]){
        intro.append(button(()=>{if(!input.value){input.value=text;input.dispatchEvent(new Event('input'));}input.focus();},{text}));
      }
      feed.replaceChildren(intro);
    }
    labels();choices();sync();
    for(const el of [select,model])H.upgradeNativeSelect?.(el,{searchable:true});
    model.addEventListener('change',()=>void saveModel(false));
    function audit(){
      const turn=S.turns.filter(x=>x.conversationId===S.currentId&&!x.hidden).at(-1);
      const children=turn?.blocks?.filter(x=>x.kind==='subagent')||[];
      const pending=turn?.blocks?.filter(x=>x.kind==='approval'&&logic.attention(x))||[];
      const failed=children.filter(logic.attention);
      tasks.hidden=!children.length&&!pending.length;
      summary.textContent=t('本轮协作','Current turn')+' · '+children.length+t(' 个子任务',' subtasks')+' · '+(pending.length+failed.length)+t(' 项需关注',' need attention');
      activity.replaceChildren();
      if(!children.length&&!pending.length)activity.append(h('p',{text:t('本轮暂无分工或待审批记录。','No assignments or pending approvals in this turn.')}));
      for(const x of [...pending,...failed,...children.filter(x=>!failed.includes(x))])
        activity.append(h('p',{text:[x.agentType||x.toolName,x.description,x.status||x.decision,x.verdict,...(x.abilities||[]).map(a=>a.name)].filter(Boolean).join(' · ')}));
      if(children.length||pending.length)activity.append(button(()=>{hide(false);H.panels.show(pending.length?'todo':'agents');},{text:t('查看执行记录','Inspect activity')}));
    }
    function schedule(){
      if(dock.hidden||timer)return;
      timer=setTimeout(()=>{timer=0;if(!dock.hidden)void refreshDock();},350);
    }
    async function refreshDock(){
      const ticket=++serial,target=id;
      labels();choices();audit();sync();displayBrief();
      if(!target){
        blocked=false;sync();
        welcome();
        return;
      }
      const conv=S.convs.get(target);
      if(!conv||conv.archived||!logic.isAssistant(conv)){
        feed.replaceChildren();blocked=true;status.textContent=t('该会话不可用，请选择其他会话。','Chat unavailable. Choose another chat.');sync();return;
      }
      try{
        const {turns,conversation}=await H.api.conversation(target);
        if(ticket!==serial||target!==id||dock.hidden)return;
        if(conversation.id!==target||!logic.isAssistant(conversation))throw Error();
        if(!loading&&conversation.origin==='assistant:app'&&(conversation.revision??0)>=(conv.revision??0)){
          S.convs.set(target,conversation);choices();
        }
        const visible=turns.filter(row=>row.conversationId===target&&!row.hidden&&!row.withdrawnAt&&!row.undone);
        const latest=visible.at(-1);
        blocked=['running','awaiting-approval','awaiting-answer'].includes(latest?.status);
        const follow=feed.scrollHeight-feed.scrollTop-feed.clientHeight<45;
        const rows=visible.slice(-25).map(turn=>{
          const answers=(turn.blocks||[]).filter(p=>p.kind==='text'&&p.text?.trim()).map(p=>p.text);
          return [turn.userText,['done','incomplete'].includes(turn.status)?answers.slice(-1):answers];
        });
        const key=JSON.stringify([target,rows]);
        if(key!==rendered){
          const pos=feed.scrollTop;
          const content=document.createDocumentFragment();
          for(const [question,answers] of rows){
            if(question)content.append(h('p',{class:'bot-out',text:question}));
            for(const answer of answers)content.append(h('div',{class:'bot-answer'},H.markdown?H.markdown(answer):h('p',{text:answer})));
          }
          feed.replaceChildren(content);
          feed.scrollTop=follow||!rendered?feed.scrollHeight:pos;
          rendered=key;
        }
        status.textContent=logic.lockedReason(conv)||(blocked?t('正在处理。如需审批，请打开完整对话。','In progress. Open the full chat for approvals.'):['error','aborted','incomplete'].includes(latest?.status)?t('本轮未完成，请查看完整对话。','Run failed. Open the full chat for details.'):'');
      }catch{if(ticket===serial){blocked=true;status.textContent=t('读取失败，请重新选择会话。','Could not load this chat. Select it again.');}}
      finally{if(ticket===serial)sync();}
    }
    async function submit(){
      if(loading||blocked||send.disabled||dock.hidden)return;
      showBrief=false;displayBrief();
      const text=input.value;
      let recipient=id;
      loading=true;sync();
      try{
        if(!recipient){
          const conversation=await H.api.createAssistant({modelId:baseModel||null});
          if(dock.hidden||conversation.origin!=='assistant:app'||!conversation.id)return;
          S.convs.set(conversation.id,conversation);
          drafts.delete('');id=recipient=conversation.id;drafts.set(id,text);rendered='';labels();choices();
        }
        const current=S.convs.get(recipient);
        if(!current||current.archived||current.origin!=='assistant:app'||id!==recipient)return;
        const prev=requests.get(recipient);
        const requestId=prev?.text===text?prev.requestId:crypto.randomUUID();
        requests.set(recipient,{text,requestId});
        await H.api.send(recipient,{text,requestId});
        requests.delete(recipient);
        input.value='';drafts.delete(recipient);blocked=true;
        if(!dock.hidden)await refreshDock();
      }catch{status.textContent=t('请核对完整对话和模型状态。已保留草稿。','Check the full chat and model status. Your draft is safe.');}
      finally{loading=false;sync();}
    }
    input.addEventListener('input',()=>{if(showBrief){showBrief=false;displayBrief();}if(!missing)notice.textContent='';drafts.set(id,input.value);sync();});
    function choose(next){
      if(loading)return;
      showBrief=!next;
      drafts.set(id,input.value);id=next;input.value=drafts.get(id)||'';
      feed.replaceChildren();rendered='';notice.textContent=status.textContent='';blocked=!!id;void refreshDock();
      if(!id)input.focus();
    }
    input.addEventListener('keydown',e=>{
      if(e.key==='Enter'&&(e.ctrlKey||e.metaKey)&&!e.isComposing){e.preventDefault();void submit();}
    });
    select.addEventListener('change',()=>choose(select.value));
    function hide(restore){
      if(dock.hidden)return;
      serial++;dock.hidden=true;panel.classList.remove('with-bot');paint();
      if(restore&&!previous)H.layout.toggleRight(false,false);
    }
    function show(){
      if(!dock.hidden){hide(true);return;}
      previous=H.layout.rightOpen();
      showBrief=!id;
      dock.hidden=false;panel.classList.add('with-bot');H.layout.toggleRight(true,false);paint();
      void refreshDock();
      const ticket=++opening;
      ready=false;sync();
      void refresh().then(data=>{
        if(dock.hidden||ticket!==opening)return;
        if(!data){notice.textContent=t('读取主模型失败，请重新打开 Bot。','Could not load the default model. Reopen Bot.');return;}
        baseModel=data.settings?.mainModelId||'';ready=true;choices();sync();
      });
      note.textContent='';
      void H.api.bot?.().then(({status})=>{
        if(!dock.hidden&&ticket===opening)note.textContent=status.enabled?t('频道已启用','Channels enabled'):t('仅本机','Local only');
      }).catch(()=>{});
    }
    window.addEventListener('harness:event',e=>{
      const changed=e.detail?.conversationId??e.detail?.turn?.conversationId??e.detail?.conversation?.id;
      if(!dock.hidden&&(e.detail?.type==='models'||changed&&(changed===id||changed===S.currentId)))schedule();
    });
    window.addEventListener('harness:current-conversation',()=>{
      briefKey='';bulletin.replaceChildren();bulletin.hidden=true;feed.hidden=false;
      if(!dock.hidden){audit();schedule();}
    });
    window.addEventListener('vernier-transcript',()=>{if(!dock.hidden)displayBrief();});
    window.addEventListener('vernier-language',schedule);
    dock.addEventListener('keydown',e=>{if(e.key==='Escape'&&!e.isComposing){e.preventDefault();e.stopPropagation();hide(true);}});
    H.botDock={show,hide,open:()=>!dock.hidden};
  }
  function chooseMode(next){
    if(next==='assistant'&&!active()&&H.botDock){H.botDock.show();return;}
    H.botDock?.hide(true);setMode(next);
  }
  function init() {
    installDock();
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
    for (const button of buttons) button.addEventListener('click', () => chooseMode(button.dataset.mode));
    switcher.addEventListener('keydown', event => {
      if (!buttons.includes(event.target) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const key = event.key;
      let target;
      if (key === 'Home') target = buttons[0];
      else if (key === 'End') target = buttons[1];
      else if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(key)) target = buttons.find(button => button !== event.target);
      if (!target) return;
      event.preventDefault();
      chooseMode(target.dataset.mode);
      if (target.getClientRects().length) target.focus();
    });
    document.addEventListener('keydown', e => {
      if (!e.ctrlKey || e.altKey || e.shiftKey || e.metaKey || (e.key !== '1' && e.key !== '2')) return;
      e.preventDefault();
      chooseMode(e.key === '1' ? 'coding' : 'assistant');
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
