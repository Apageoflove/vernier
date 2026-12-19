/* Local operator sidebar: project tree, typed previews, and line-based diffs. */
(() => {
  'use strict';
  let project='', task=null, request, tab='overview', manual=false;
  let scope='',generation=0, selection=0, selected='', activeUrl='', treeLoaded=false, diffKey='';
  const el=id=>document.getElementById(id);
  const expanded=new Set();
  function node(tag,text='',cls=''){const e=document.createElement(tag);e.textContent=text;if(cls)e.className=cls;return e;}
  function button(label,action){const b=node('button',label);b.type='button';b.addEventListener('click',action);return b;}
  function api(op,body){return request('/api/explorer/'+op,{method:'POST',body:JSON.stringify({project,...body})});}
  function forgetUrl(){if(activeUrl)URL.revokeObjectURL(activeUrl);activeUrl='';}
  function clearPreview(){selection++;selected='';forgetUrl();el('file-preview').replaceChildren();el('file-preview').hidden=true;}
  function showTab(value,byUser=true){
    tab=value;if(byUser){manual=true;sessionStorage.setItem('zhiheng.explorer.'+scope,value);}
    document.body.dataset.inspectorTab=value;
    for(const b of document.querySelectorAll('[data-explorer-tab]')) b.setAttribute('aria-pressed',String(b.dataset.explorerTab===value));
    el('explorer-files').hidden=value!=='files';el('explorer-changes').hidden=value!=='changes';
    if(value==='files'&&!treeLoaded)reloadTree();
    if(value==='changes')renderDiff();
  }
  function reloadTree(){
    generation++;const tree=el('file-tree');tree.replaceChildren();
    el('explorer-project').textContent=project||'请先选择项目目录';
    treeLoaded=!!project;
    if(project)void loadBranch(tree,'',0,generation);
  }
  async function loadBranch(container,path,offset,epoch){
    const busy=node('span','正在读取…','exp-hint');container.append(busy);
    try{
      const data=await api('list',{path,offset});
      if(epoch!==generation||!container.isConnected)return;
      for(const item of data.entries){
        if(item.kind==='folder'){
          const d=node('details','','tree-folder');const title=node('summary',item.name);title.title=item.path;
          const children=node('div','','tree-children');let loaded=false;
          d.append(title,children);d.open=expanded.has(item.path);
          d.addEventListener('toggle',()=>{
            if(epoch!==generation)return;
            if(d.open){expanded.add(item.path);if(!loaded){loaded=true;void loadBranch(children,item.path,0,epoch);}}
            else expanded.delete(item.path);
          });
          container.append(d);
        }else{
          const b=button(item.name,()=>void openFile(item.path));b.className='tree-file';b.title=item.path;b.dataset.file=item.path;
          b.setAttribute('aria-label',item.name);
          b.classList.toggle('chosen',item.path===selected);
          container.append(b);
        }
      }
      if(!data.entries.length&&!offset)container.append(node('p','空文件夹','exp-hint'));
      if(data.nextOffset!==null){const more=button('加载更多',()=>{more.remove();void loadBranch(container,path,data.nextOffset,epoch);});container.append(more);}
    }catch(e){if(epoch===generation){const retry=button('重新读取',()=>{retry.remove();void loadBranch(container,path,offset,epoch);});retry.title=e.message;container.append(node('p',e.message,'exp-hint'),retry);}}
    finally{busy.remove();}
  }
  function bytes(n){return n<1024?n+' B':n<1048576?(n/1024).toFixed(1)+' KB':(n/1048576).toFixed(1)+' MB';}
  async function openFile(path,page=1){
    const turn=++selection;selected=path;forgetUrl();
    const panel=el('file-preview');panel.hidden=false;panel.replaceChildren(node('p','正在读取文件…','exp-hint'));
    for(const b of el('file-tree').querySelectorAll('button[data-file]')) b.classList.toggle('chosen',b.dataset.file===path);
    try{
      const file=await api('preview',{path});if(turn!==selection)return;
      const header=node('div','','preview-head');header.append(node('strong',file.name),button('关闭',closePreview));
      const meta=node('p',file.path+' · '+bytes(file.size),'exp-hint');
      const display=node('div','','preview-body');const actions=node('div','','preview-actions');
      actions.append(button('放大查看',()=>{const d=el('preview-dialog');if(!d.open){el('wide-preview').append(panel);d.showModal();}}));
      if(file.native)actions.append(button('用本地应用打开',()=>void systemOpen('open')));
      actions.append(button('在资源管理器中显示',()=>void systemOpen('reveal')));
      async function systemOpen(mode){try{await api('open',{path,mode});}catch(e){if(turn===selection)meta.textContent=e.message;}}
      panel.replaceChildren(header,meta,actions,display);
      if(file.inline&&['image','pdf','audio','video'].includes(file.kind)){
        if(file.kind==='pdf'){
          const pager=node('div','','preview-actions');const prev=button('上一页',()=>void openFile(path,page-1));prev.disabled=page===1;
          const next=button('下一页',()=>void openFile(path,page+1));next.disabled=page>=file.pages;
          pager.append(prev,node('span',page+' / '+file.pages),next);display.append(pager);
        }
        const blob=await window.harnessMedia({project,path,page});if(turn!==selection)return;
        const media=node(['audio','video'].includes(file.kind)?file.kind:'img');
        if(media.tagName==='IMG')media.alt=file.name+(file.kind==='pdf'?' · 第 '+page+' 页':'');
        else {media.controls=true;media.preload='metadata';}
        media.addEventListener('error',()=>display.append(node('p','当前浏览器无法解码，可使用本地应用。','exp-hint')),{once:true});
        activeUrl=URL.createObjectURL(blob);media.src=activeUrl;display.append(media);
      }else{
        display.append(node('pre',file.text??'此格式可在本机资源管理器中查看。','file-text'));
        if(file.truncated)display.append(node('p','预览已截短。','exp-hint'));
      }
    }catch(e){if(turn===selection)panel.replaceChildren(node('p',e.message,'error-text'),button('关闭',closePreview));}
  }
  function closePreview(){const dialog=el('preview-dialog');if(dialog.open)dialog.close();clearPreview();}
  /** Render a unified patch with old and new line numbers. All file data remains text. */
  function patchView(patch){
    const view=node('div','','patch-grid');let oldLine=0,newLine=0;
    for(const raw of patch.split('\n').slice(0,1500)){
      if(!raw)continue;
      const line=node('div','','patch-line');let old='',next='';
      const h=/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      if(h){oldLine=Number(h[1]);newLine=Number(h[2]);line.classList.add('hunk');}
      else if(raw.startsWith('diff --git')||raw.startsWith('index ')||raw.startsWith('--- ')||raw.startsWith('+++ '))line.classList.add('hunk');
      else if(raw.startsWith('+')){next=String(newLine++);line.classList.add('added');}
      else if(raw.startsWith('-')){old=String(oldLine++);line.classList.add('removed');}
      else if(raw.startsWith(' ')){old=String(oldLine++);next=String(newLine++);}
      line.append(node('span',old,'lineno'),node('span',next,'lineno'),node('code',raw));view.append(line);
    }
    if(patch.split('\n').length>1500)view.append(node('p','此处显示前 1500 行。','exp-hint'));
    return view;
  }
  function renderDiff(){
    const turns=task?.processTurns??[];
    const key=JSON.stringify([task?.id,turns.map(t=>[t.id,t.changesRevision??t.changes?.length??0])]);
    if(key===diffKey)return;diffKey=key;
    const changes=turns.flatMap(t=>(t.changes??[]).map((c,i)=>({c,key:t.id+'/'+(c.net?c.path:i)})));
    const holder=el('file-changes');const wasOpen=new Set([...holder.querySelectorAll('details[open]')].map(d=>d.dataset.key));holder.replaceChildren();
    if(!changes.length)holder.append(node('p','当前任务暂无已记录的修改。','exp-hint'));
    for(const {c,key} of changes){
      const box=node('details','','change-card');box.dataset.key=key;box.open=wasOpen.has(key);
      const name=node('summary',c.path.split(/[\\/]/).at(-1)+' · L'+c.line);name.title=c.path;box.append(name);
      if(c.created)box.append(node('p','新建文件','exp-hint'));
      if(c.patch){let painted=false;const paint=()=>{if(!painted&&box.open){painted=true;box.append(patchView(c.patch));if(c.patchTruncated)box.append(node('p','此处显示部分差异。','exp-hint'));}};box.addEventListener('toggle',paint);paint();}
      else {
        box.append(node('p','改动片段','exp-hint'),node('pre',c.before||'（空）','removed'),node('pre',c.after||'（空）','added'));
        if(c.truncated||c.patchTruncated)box.append(node('p','记录已截短。','exp-hint'));
      }
      holder.append(box);
    }
  }
  let gitEpoch=0;
  async function gitDiff(){
    const current=++gitEpoch,root=project,view=el('git-preview');
    if(!root){view.textContent='请先选择项目目录';return;}
    view.textContent='正在获取差异…';
    try{
      const d=await api('git',{});if(root!==project||current!==gitEpoch)return;view.replaceChildren();
      if(!d.repository){view.textContent='此目录不属于 Git 仓库。';return;}
      for(const [title,value] of [['未暂存',d.unstaged],['已暂存',d.staged]])if(value){
        const box=node('details');box.open=true;box.append(node('summary',title),patchView(value));view.append(box);
      }
      if(d.untracked?.length){view.append(node('h3','未跟踪文件'));for(const file of d.untracked)view.append(node('p',file,'exp-filename'));}
      if(!view.childElementCount)view.textContent='工作区干净。';
      if(d.truncated)view.append(node('p','差异过长，已截短。','exp-hint'));
    }catch(e){if(root===project&&current===gitEpoch)view.textContent=e.message;}
  }
  function update(context){
    request=context.request;const id=context.task?.id??'compose';const changed=project!==context.project||scope!==id;
    project=context.project;task=context.task;
    if(changed){scope=id;generation++;gitEpoch++;closePreview();expanded.clear();treeLoaded=false;el('file-tree').replaceChildren();el('git-preview').replaceChildren();diffKey='';const saved=sessionStorage.getItem('zhiheng.explorer.'+id);manual=!!saved;showTab(saved||'overview',false);}
    if(!manual&&task?.processTurns?.some(t=>t.changes?.length)&&tab==='overview')showTab('changes',false);
    if(tab==='changes')renderDiff();
  }
  document.addEventListener('DOMContentLoaded',()=>{
    for(const b of document.querySelectorAll('[data-explorer-tab]'))b.onclick=()=>showTab(b.dataset.explorerTab);
    el('refresh-files').onclick=reloadTree; el('git-button').onclick=gitDiff;
    el('wide-close').onclick=()=>el('preview-dialog').close();
    el('preview-dialog').addEventListener('close',()=>el('preview-slot').append(el('file-preview')));
  });
  window.harnessExplorer={update,showTab};
})();
