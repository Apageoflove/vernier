/** Purely decorative. Keep the last bitmap for the exit transition, never the render loop. */
export const fields = [['scale','Vernier Scale'],['contour','Iso Contour'],['reticle','Optical Reticle'],['off','关闭']] as const;
const key='zh.v2.vernier.field';
export function preference(){
  const saved=localStorage.getItem(key);
  return fields.find(([id])=>id===saved)?.[0]??'scale';
}
export function setField(id:string){
  localStorage.setItem(key,id);
  window.dispatchEvent(new Event('vernier-field'));
}

export function mountField(){
  const host=document.getElementById('chat-view');
  if(!host || !document.documentElement.hasAttribute('data-presentation'))return;
  const canvas=document.createElement('canvas');
  canvas.className='kinetic';
  canvas.setAttribute('aria-hidden','true');
  const ctx=canvas.getContext('2d');
  if(!ctx)return;
  host.prepend(canvas);
  let focused=document.hasFocus();
  const motion=matchMedia('(prefers-reduced-motion: reduce)');
  const controller=new AbortController(), opts={signal:controller.signal};
  let mode=preference(), raf=0, last=0, w=0,h=0, t=0, x=0,y=0, tx=0,ty=0, seen=true;
  const TAU=2*Math.PI;
  let ratio=1, axis=0,ink='',dark=false;
  // Work in CSS coordinates but put each hairline through a device pixel centre.
  const snap=(u:number)=>(Math.floor(u*ratio)+.5)/ratio;
  function draw(c:CanvasRenderingContext2D){
    c.clearRect(0,0,w,h);
    c.save();
    const cx=w*.5+x,cy=axis+y,r=Math.min(w,h);
    c.strokeStyle=ink;c.fillStyle=ink;
    c.lineWidth=1/ratio;
    c.font='10px Consolas, monospace';c.textAlign='center';
    const rule=(x1:number,y1:number,x2:number,y2:number)=>{
      c.moveTo(snap(x1),snap(y1));c.lineTo(snap(x2),snap(y2));
    };
    const gap=Math.min(106,w*.27);
    if(mode==='scale'){
      // Two straight scales, 10 fixed divisions to 9 travelling divisions. Never modulate
      // the slit lengths with a wave: only the index and the relative graduations move.
      const pitch=8, fine=7.2, delta=4*Math.sin(t*.41)+1.2*Math.sin(t*.83);
      for(const side of [-1,1]){
        const reach=w*.5-16;
        if(reach<=gap)continue;
        const at=(d:number)=>cx+side*d;
        const cursor=gap+(reach-gap)*(.5+.415*Math.sin(t*.36+side*.52));
        // A drifting band of light gives the eye continuity between the discrete marks.
        const beam=c.createLinearGradient(at(cursor)-84,0,at(cursor)+84,0);
        beam.addColorStop(0,'transparent');beam.addColorStop(.5,ink);beam.addColorStop(1,'transparent');
        c.save();c.globalAlpha=dark?.052:.035;c.fillStyle=beam;
        c.fillRect(at(cursor)-84,cy-94,168,124);c.restore();
        c.globalAlpha=.2;c.beginPath();
        rule(at(gap),cy,at(reach),cy);rule(at(gap),cy+5,at(reach),cy+5);c.stroke();
        for(let i=0;i<=(reach-gap)/pitch;i++){
          const d=gap+i*pitch,u=at(d);
          const major=i%10===0,mid=i%5===0;
          const lum=Math.exp(-(((cursor-d)/43)**2));
          c.beginPath();c.globalAlpha=(major?.49:mid?.34:.21)+lum*.17;
          rule(u,cy-2,u,cy-(major?38:mid?23:12));c.stroke();
          if(major&&d<reach-12){
            c.globalAlpha=.46;
            c.fillText((i===0?'':side<0?'−':'+')+String(i).padStart(2,'0'),u,cy-48);
          }
          // Diffraction slits share a horizontal datum and a fixed height.
          c.globalAlpha=(dark?.125:.102)+lum*.15;c.beginPath();
          rule(u,cy-(major?68:43),u,cy-94);
          if(i%5!==0)rule(u+side*2.5,cy-43,u+side*2.5,cy-94);
          c.stroke();
        }
        c.beginPath();c.globalAlpha=.26;
        for(let i=1;i*fine+gap+delta<reach;i++){
          const u=at(gap+i*fine+delta);
          rule(u,cy+7,u,cy+(i%10===0?30:i%5===0?22:14));
        }
        c.stroke();
        const index=at(cursor);
        c.globalAlpha=.57+.1*Math.sin(t*.8);c.beginPath();
        c.moveTo(index,cy-108);c.lineTo(index,cy+44);c.stroke();
        c.beginPath();rule(index-3,cy-108,index+3,cy-108);rule(index-3,cy+44,index+3,cy+44);c.stroke();
      }
    }else if(mode==='contour'){
      c.translate(cx,cy);c.lineWidth=Math.max(1/ratio,.85);
      for(let k=0;k<42;k++){
        c.beginPath();c.globalAlpha=dark?(k%5===0?.14:.10):(k%5===0?.12:.085);
        for(let i=0;i<=320;i++){
          const a=TAU*i/320;
          const rho=(.175+k*.017)*r*(1+.10*Math.sin(3*a+.12*t+k*.047)+.075*Math.cos(5*a-.11*t-k*.079));
          c.lineTo(rho*1.54*Math.cos(a),rho*.84*Math.sin(a));
        }
        c.closePath();c.stroke();
      }
    }else if(mode==='reticle'){
      const rad=r*.315;
      for(const radius of [rad*.72,rad-6,rad+22]){
        c.globalAlpha=radius===rad-6?.26:.13;
        c.beginPath();c.arc(cx,cy,radius,0,TAU);c.stroke();
      }
      c.globalAlpha=.33;c.beginPath();
      for(let i=0;i<240;i++){
        const a=i*TAU/240, outer=rad+(i%20===0?16:i%5===0?9:4);
        c.moveTo(cx+rad*Math.cos(a),cy+rad*Math.sin(a));
        c.lineTo(cx+outer*Math.cos(a),cy+outer*Math.sin(a));
      }
      c.stroke();c.globalAlpha=.23;c.beginPath();
      const span=Math.min(cy,h-cy-132,rad+66);
      for(const side of [-1,1]){
        rule(cx+side*gap,cy,cx+side*(w/2-42),cy);
        rule(cx,cy+side*76,cx,cy+side*span);
        for(let i=1;i<=7;i++)rule(cx+side*(rad+i*12),cy-3,cx+side*(rad+i*12),cy+3);
        for(const sign of [-1,1]){
          const u=cx+side*(w/2-36),v=cy+sign*(span-18);
          rule(u,v,u-side*16,v);rule(u,v,u,v-sign*16);
          c.fillText((side<0?'−':'+')+String(Math.round(w/2-36)).padStart(3,'0')+'  '+(sign<0?'−':'+')+String(Math.round(span-18)).padStart(3,'0'),u-side*54,v-sign*12);
        }
      }
      c.stroke();
      c.globalAlpha=.56;
      const a=t*.14;
      c.beginPath();c.arc(cx,cy,rad+22,a,a+.12);c.stroke();
    }
    c.restore();
  }
  function frame(now:number){
    if(now-last>=15){
      const dt=Math.min(.05,(now-last)/1000),blend=1-Math.exp(-dt*5.2);
      t+=dt;last=now;
      x+=(tx-x)*blend;y+=(ty-y)*blend;
      draw(ctx!);
    }
    raf=requestAnimationFrame(frame);
  }
  function sync(){
    cancelAnimationFrame(raf);raf=0;
    last=performance.now();mode=preference();
    if(motion.matches){t=0;x=0;y=0}
    canvas.hidden=mode==='off';
    if(canvas.hidden||!seen||document.hidden||!w||!h||host!.hidden||host!.dataset.studio==='canvas')return;
    dark=document.documentElement.dataset.theme==='dark';
    ink=getComputedStyle(canvas).color;
    draw(ctx!);
    if(!motion.matches&&focused&&document.hasFocus())raf=requestAnimationFrame(frame);
  }
  function resize(){
    w=canvas.clientWidth;h=canvas.clientHeight;
    ratio=devicePixelRatio||1;
    const mark=host!.querySelector('.vernier-sign')?.getBoundingClientRect();
    axis=mark?.height?mark.top+mark.height/2-canvas.getBoundingClientRect().top:h*.41;
    canvas.width=Math.round(w*ratio);canvas.height=Math.round(h*ratio);
    ctx!.setTransform(ratio,0,0,ratio,0,0);
    sync();
  }
  const size=new ResizeObserver(resize);size.observe(canvas);
  const viewport=host.querySelector('#chat-scroll');
  if(viewport)size.observe(viewport);
  window.addEventListener('resize',resize,opts);
  const visibility=new IntersectionObserver(([entry])=>{seen=entry.isIntersecting;sync()});visibility.observe(canvas);
  const style=new MutationObserver(sync);
  style.observe(document.documentElement,{attributes:true,attributeFilter:['data-theme']});
  style.observe(host,{attributes:true,attributeFilter:['hidden','data-studio']});
  window.addEventListener('pointermove',e=>{tx=14*(e.clientX/innerWidth-.5);ty=10*(e.clientY/innerHeight-.5)},opts);
  window.addEventListener('blur',()=>{focused=false;cancelAnimationFrame(raf);raf=0},opts);
  window.addEventListener('focus',()=>{focused=true;sync()},opts);
  window.addEventListener('vernier-field',sync,opts);
  document.addEventListener('visibilitychange',sync,opts);
  motion.addEventListener('change',sync,opts);
  const dock=host.querySelector<HTMLElement>('#composer-wrap');
  const recede=()=>canvas.classList.add('recede');
  // The shell auto-focuses a fresh composer. Only human focus or actual text dims the scale.
  dock?.addEventListener('pointerdown',e=>{if((e.target as Element).closest('textarea,[contenteditable]'))recede();},opts);
  dock?.addEventListener('focusin',e=>{if(e.relatedTarget&&(e.target as Element).matches('textarea,[contenteditable]'))recede();},opts);
  dock?.addEventListener('input',()=>canvas.classList.toggle('recede',!!host.querySelector<HTMLTextAreaElement>('#input')?.value),opts);
  dock?.addEventListener('focusout',()=>canvas.classList.remove('recede'),opts);
  sync();
  return ()=>{
    cancelAnimationFrame(raf);controller.abort();size.disconnect();visibility.disconnect();style.disconnect();
    canvas.classList.add('depart');
    if(motion.matches||canvas.hidden)canvas.remove();
    else window.setTimeout(()=>canvas.remove(),480);
  };
}
