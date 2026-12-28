// Selections stay local until the user sends the ordinary, editable composer draft.
(() => {
  'use strict';
  const H=window.H,h=H.h;
  const input=()=>document.getElementById('input')?.value||'';
  const button=(text,click,cls='btn')=>h('button',{type:'button',class:cls,text,onclick:click});
  const nextNumber=()=>1+Math.max(0,...Array.from(input().matchAll(/^【标注 (\d{1,4})】/gm),m=>Number(m[1])));
  const quote=text=>text.split('\n').map(line=>'> '+line).join('\n');
  const action=button('添加标注',note,'btn quote-action');
  let selected, selectionTimer, markers=[];
  function hide(){action.remove();selected=undefined;}
  function pick(){
    const s=window.getSelection();
    if(!s?.rangeCount||s.isCollapsed)return hide();
    const range=s.getRangeAt(0).cloneRange(),el=range.commonAncestorContainer;
    const turn=(el.nodeType===1?el:el.parentElement)?.closest('#chat .turn');
    if(!turn||document.querySelector('dialog[open]'))return hide();
    const text=s.toString().trim(),r=range.getBoundingClientRect();
    if(!r.width||!text)return hide();
    selected={text,range,owner:H.state.currentId,turn};
    document.body.append(action);
    action.style.left=Math.max(8,Math.min(innerWidth-action.offsetWidth-8,r.left+(r.width-action.offsetWidth)/2))+'px';
    action.style.top=Math.max(6,r.top>48?r.top-44:Math.min(innerHeight-42,r.bottom+5))+'px';
  }
  action.onpointerdown=e=>e.preventDefault();
  document.addEventListener('selectionchange',()=>{clearTimeout(selectionTimer);selectionTimer=setTimeout(pick,130);});
  document.addEventListener('scroll',hide,true);
  document.addEventListener('keydown',e=>{if(e.key==='Escape')hide();});
  function refresh(){
    markers=markers.filter(m=>{
      const keep=m.owner===H.state.currentId&&m.turn.isConnected&&input().includes(m.reference);
      if(!keep)m.badge.remove();
      return keep;
    });
    if(window.CSS?.highlights&&window.Highlight){
      CSS.highlights.delete('vernier-notes');
      if(markers.length)CSS.highlights.set('vernier-notes',new Highlight(...markers.map(m=>m.range)));
    }
  }
  window.addEventListener('harness:current-conversation',()=>{hide();refresh();});
  document.addEventListener('input',()=>{if(markers.length)queueMicrotask(refresh);},true);
  window.addEventListener('harness:event',e=>{if(markers.length&&e.detail?.type==='turn')refresh();});
  async function note(){
    const record=selected;hide();
    if(!record)return;
    const {text,range,turn,owner}=record;
    if(text.length>8000)return H.toast('单次引用最多 8,000 字，请缩小选区','warning');
    const field=h('textarea',{class:'note-field',placeholder:'写下希望修改的地方，留空则只引用',maxlength:2000,'aria-label':'标注说明'});
    const body=h('div',{class:'quote-preview'},h('blockquote',{text}),field);
    const pending=H.confirm({title:'标注选中文本',body,ok:'加入草稿'});
    field.focus();
    if(!await pending)return;
    if(owner!==H.state.currentId||!turn.isConnected)return H.toast('原会话已变化，请重新选择','warning');
    const n=nextNumber(),reference='【标注 '+n+'】\n'+quote(text);
    const entry=reference+(field.value.trim()?'\n说明：'+field.value.trim():'');
    if(!H.composer.annotate(entry))return H.toast('草稿暂不可编辑','warning');
    const badge=button(String(n),()=>{range.startContainer.parentElement?.scrollIntoView({block:'center'});H.toast(field.value.trim()||text.slice(0,90));},'note-pin');
    badge.title='标注 '+n+' · '+(field.value.trim()||text.slice(0,60));
    const parent=range.startContainer.parentElement?.closest('.blk,.user-row')||turn;
    let pins=parent.querySelector(':scope > .note-pins');
    if(!pins){pins=h('span',{class:'note-pins'});parent.append(pins);}
    pins.append(badge);markers.push({...record,badge,reference});refresh();
  }
  function image(img,close){
    if(!img?.naturalWidth)return H.toast('请等待图片加载完成','warning');
    const owner=H.state.currentId, regions=[];
    const canvas=h('canvas',{'aria-label':'在图片上拖动框选，可添加多处标注'});
    const ratio=Math.min(1,3072/Math.max(img.naturalWidth,img.naturalHeight));
    canvas.width=Math.max(1,Math.round(img.naturalWidth*ratio));canvas.height=Math.max(1,Math.round(img.naturalHeight*ratio));
    const ctx=canvas.getContext('2d'), side=h('div',{class:'region-list'});
    const save=button('加入草稿',commit,'btn primary');
    const undo=button('撤销上一处',()=>{regions.pop();draw();render();});
    const cancel=button('取消',()=>dialog.close());
    const dialog=h('dialog',{class:'note-studio','aria-label':'标注图片'},
      h('header',{},h('strong',{text:'标注图片'}),h('span',{text:'拖动框选区域，再填写修改意见'}),cancel),
      h('div',{class:'region-body'},h('div',{class:'region-stage'},canvas),side),
      h('footer',{},h('span',{text:'生成标注副本，原图保持不变'}),undo,save));
    let from, pointer;
    function draw(extra){
      ctx.drawImage(img,0,0,canvas.width,canvas.height);
      const size=Math.max(10,Math.min(canvas.width,canvas.height)/23);
      [...regions,...(extra?[extra]:[])].forEach(({x,y,w,h},i)=>{
        ctx.lineWidth=Math.max(1.6,size/10);ctx.strokeStyle='#ff543b';ctx.fillStyle='#ff543b16';
        ctx.fillRect(x,y,w,h);ctx.strokeRect(x,y,w,h);
        const l=Math.min(canvas.width-size,x),t=y>size?y-size:y;
        ctx.fillStyle='#ce341e';ctx.fillRect(l,t,size,size);
        ctx.fillStyle='white';ctx.font='bold '+size*.72+'px sans-serif';ctx.textAlign='center';ctx.textBaseline='middle';
        ctx.fillText(String(i+1),l+size/2,t+size/2);
      });
    }
    function render(){
      save.disabled=undo.disabled=!regions.length;
      side.replaceChildren(...regions.map((r,i)=>{
        const field=h('textarea',{value:r.note,placeholder:'这处需要怎么改？',maxlength:600,'aria-label':'区域 '+(i+1)+' 的说明'});
        field.oninput=()=>r.note=field.value;
        return h('section',{},h('div',{},h('strong',{text:'区域 '+(i+1)}),button('移除',()=>{regions.splice(i,1);draw();render();},'link-btn')),field);
      }));
      if(!regions.length)side.append(h('p',{text:'在左侧图片上框选第一处。可连续标注多处，按 Esc 取消。'}));
    }
    function point(e){
      const r=canvas.getBoundingClientRect(),unit=n=>Math.max(0,Math.min(1,n));
      return [unit((e.clientX-r.left)/r.width)*canvas.width,unit((e.clientY-r.top)/r.height)*canvas.height];
    }
    function rect(e){
      const [a,b]=from,[c,d]=point(e);
      return {x:Math.min(a,c),y:Math.min(b,d),w:Math.abs(a-c),h:Math.abs(b-d),note:''};
    }
    canvas.onpointerdown=e=>{
      if(from||e.button!==0)return;
      if(regions.length>=12)return H.toast('每张图片最多标注 12 处','warning');
      pointer=e.pointerId;canvas.setPointerCapture(pointer);from=point(e);
    };
    canvas.onpointermove=e=>{if(from&&pointer===e.pointerId)draw(rect(e));};
    canvas.onpointercancel=()=>{from=null;draw();};
    canvas.onpointerup=e=>{
      if(!from||pointer!==e.pointerId)return;
      const region=rect(e);from=null;
      if(region.w<3||region.h<3){draw();return;}
      regions.push(region);draw();render();side.querySelector('section:last-child textarea').focus();
    };
    async function commit(){
      if(!regions.length||from||save.disabled)return;
      save.disabled=true;
      try{
        const percent=n=>Math.round(n*1000)/10+'%';
        const text='【标注 '+nextNumber()+'】图片区域（左上角为原点）\n'+regions.map(({x,y,w,h,note},i)=>
          (i+1)+'. '+[x/canvas.width,y/canvas.height,w/canvas.width,h/canvas.height].map(percent).join('，')+'（左、上、宽、高） '+note).join('\n');
        const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));
        if(!blob||owner!==H.state.currentId||!dialog.open)throw Error('图片或会话发生变化，请重新标注');
        if(!H.composer.annotate(text,new File([blob],'标注-'+Date.now()+'.png',{type:'image/png'})))throw Error('未添加图片，请核对附件限制或模型能力');
        dialog.close();close();H.composer.focus();
      }catch(e){H.toast(e.message,'error');save.disabled=false;}
    }
    dialog.onclose=()=>dialog.remove();
    document.body.append(dialog);dialog.showModal();draw();render();
  }
  H.annotations={image};
})();
