/** Local room dialog. Only a deliberate send dispatches a turn. */
export async function openRooms(H) {
  const h = H.h, api = H.api.rooms;
  const body = h('div', {class:'set-content'}), status = h('p', {role:'status'});
  const dialog = h('dialog', {'aria-label':'MausBot 房间'}, body, status,
    h('button', {class:'btn',text:'关闭',onclick:()=>dialog.close()}));
  dialog.addEventListener('close',()=>dialog.remove(),{once:true});
  document.body.append(dialog); dialog.showModal();
  let busy = false;
  function button(label, action) {
    return h('button',{class:'btn',text:label,onclick:async()=>{
      if(busy) return;
      busy=true;body.inert=true;status.textContent='处理中…';
      try {await action();status.textContent='';} catch(e){status.textContent=e.message;}
      finally {busy=false;body.inert=false;}
    }});
  }
  function importPanel(roles) {
    const file=h('input',{type:'file',accept:'.json','aria-label':'选择 groups.json'});
    const preview=h('div',{}), known=new Map(roles.map(r=>[r.id,r.name]));
    const validId=v=>typeof v==='string' && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(v);
    let generation=0;
    file.addEventListener('change',async()=>{
      const version=++generation, source=file.files[0];file.value='';preview.replaceChildren();
      if(!source) return;
      try {
        if(source.name.toLowerCase()!=='groups.json' || source.size>16*1024*1024) throw Error('请选择不超过 16 MiB 的 groups.json');
        const groups=JSON.parse((await source.text()).replace(/^\uFEFF/,''));
        if(version!==generation) return;
        if(!Array.isArray(groups)) throw Error('groups.json 顶层应为房间数组');
        const counts=new Map(),threadCounts=new Map();
        const count=(map,id)=>{if(validId(id)){const key=id.toLowerCase();map.set(key,(map.get(key)??0)+1);}};
        for(const g of groups){count(counts,g?.id);if(Array.isArray(g?.tasks))for(const t of g.tasks)count(threadCounts,t?.threadId);}
        let skipped=0;
        for(const g of groups){
          if(!g || g.dm!==undefined && g.dm!==false){skipped++;continue;}
          const label=typeof g.name==='string'?g.name:'未命名房间';
          const block=h('section',{class:'set-card'},h('h3',{text:label}));preview.append(block);
          if(!validId(g.id) || counts.get(g.id.toLowerCase())!==1 || !validId(g.threadId) || !Array.isArray(g.memberIds) || !g.memberIds.every(validId) || !Array.isArray(g.tasks)){
            block.append(h('p',{text:'身份、成员或任务列表无效，无法导入。'}));continue;
          }
          const memberIds=g.memberIds.map(id=>id.toLowerCase()), primary=g.threadId.toLowerCase();
          block.append(h('p',{text:`房间 ${g.id}`}),...memberIds.map(id=>h('p',{text:`${known.get(id)??'未导入成员'} · ${id}`})));
          if(typeof g.name!=='string' || !g.name.trim() || g.name.length>100 || !memberIds.length || memberIds.length>32 || new Set(memberIds).size!==memberIds.length || memberIds.some(id=>!known.has(id))){
            block.append(h('p',{text:'请先按原 UUID 导入全部成员，并核对名称和重复身份。'}));continue;
          }
          const choices=[];
          for(const task of g.tasks){
            if(!validId(task?.threadId) || threadCounts.get(task.threadId.toLowerCase())!==1 || typeof task.title!=='string' || !task.title.trim() || task.title.length>200){
              block.append(h('p',{text:'一项线程缺少唯一 ID 或有效标题，已跳过。'}));continue;
            }
            const threadId=task.threadId.toLowerCase(), current=threadId===primary;
            const box=h('input',{type:'checkbox',checked:current,disabled:current});
            block.append(h('label',{},box,`${task.title} · ${threadId}${current?'（活动线程，必选）':''}`));
            choices.push({box,task:{threadId,title:task.title}});
          }
          if(!choices.some(x=>x.task.threadId===primary)){block.append(h('p',{text:'活动线程没有唯一对应的任务，无法导入。'}));continue;}
          const identity={id:g.id,name:g.name,memberIds,threadId:primary};
          block.append(button('确认导入此房间和所选线程',async()=>view(await api('importGroup',{...identity,tasks:choices.filter(x=>x.box.checked).map(x=>x.task)}))));
        }
        if(skipped || !groups.length) preview.append(h('p',{text:groups.length?`跳过 ${skipped} 项私聊或无效记录。`:'没有房间。'}));
      } catch(e){if(version===generation)preview.textContent=e instanceof SyntaxError?'文件不是有效 JSON。':e.message;}
    });
    return h('section',{},h('h3',{text:'从 groups.json 导入房间'}),h('p',{text:'在本机预览房间名称、成员 UUID、任务标题与线程 UUID。确认后建立空线程，消息、公告、路径、权限和引擎状态均留在原文件。'}),file,preview);
  }
  async function list() {
    const data=await api();
    const name=h('input',{class:'input','aria-label':'房间名称',maxLength:100});
    const checks=data.roles.map(role=>({role,box:h('input',{type:'checkbox'})}));
    body.replaceChildren(h('h2',{text:'MausBot 房间'}),...data.rooms.map(room=>button(`${room.name} · ${room.id}`,async()=>view(await api('get',{room:room.id})))),
      importPanel(data.roles), h('h3',{text:'创建房间'}), name,...checks.map(({role,box})=>h('label',{},box,`${role.name} · ${role.id}`)),
      checks.length ? button('创建房间',async()=>view(await api('create',{name:name.value,members:checks.filter(x=>x.box.checked).map(x=>x.role.id)}))) : h('p',{text:'先在设置的机器人页保存引擎角色。'}));
  }
  function view(room) {
    const role=h('select',{'aria-label':'回复角色','data-native':''},room.members.map(r=>h('option',{value:r.id,text:`${r.name} · ${r.id}`,selected:r.id===room.active})));
    const message=h('textarea',{rows:3,class:'input','aria-label':'房间消息',maxLength:16000});
    const threads=h('select',{'aria-label':'房间线程','data-native':''},room.threads.map(t=>h('option',{value:t.thread,text:`${t.title} · ${t.thread}`,selected:t.thread===room.thread})));
    let retry;
    body.replaceChildren(button('房间列表',list),h('h2',{text:room.name}),h('p',{text:`线程 ${room.thread}`}),
      threads,button('打开所选线程',async()=>view(await api('get',{room:room.id,thread:threads.value}))),
      ...room.entries.map(e=>h('section',{class:'set-card'}, h('strong',{text:room.members.find(r=>r.id===e.role)?.name}),h('p',{text:e.message}),h('p',{text:e.answer}),
        h('details',{},h('summary',{text:`交接记录 · ${e.status}`}),h('p',{text:`${e.previous} → ${e.role}`}),h('p',{text:`请求 ${e.id} · 对话 ${room.conversation} · 轮次 ${e.turn ?? '未记录'}`})))),
      role,message,button('交给所选角色回复',async()=>{
        if(!message.value.trim()) throw Error('请输入要继续或交接的消息。');
        if(!retry || retry.message!==message.value || retry.role!==role.value) retry={room:room.id,thread:room.thread,role:role.value,message:message.value,request:crypto.randomUUID()};
        view(await api('send',retry));
      }),button('刷新记录',async()=>view(await api('get',{room:room.id,thread:room.thread}))));
  }
  try {await list();} catch(e){status.textContent=e.message;}
}