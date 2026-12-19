// Mount before the shared boot path. No second editor, API client or subscription is created.
import { mount, unmount } from 'svelte';
import Review from './Review.svelte';
import FileTools from './FileTools.svelte';
import Dashboard from './Dashboard.svelte';
import { activity } from './flow.ts';
import { adjust, measure, preferences, type Preferences } from './layout.ts';
import './theme.css';
import GraphStudio from './GraphStudio.svelte';
import './studio.css';
import './atelier.css';

const H = (window as any).H;
const record = 'trutina.presentation.v1';
/** Resolve the active Coding conversation at click time. Never reuse a stale or Bot identity. */
function library(mode:'settings'|'library') {
  const current=H.current?.();
  const conversationId=current&&!H.assistant?.active()&&!H.assistant?.isAssistant(current)?current.id:null;
  H.layout.closeNarrowLeft();
  window.dispatchEvent(new CustomEvent('trutina-library',{detail:{mode,conversationId}}));
}
/** Resolve required anchors before installing listeners on the shared workbench. */
function byId(id:string):HTMLElement {
  const node=document.getElementById(id);
  if (!node) throw Error('Missing UI anchor '+id);
  return node;
}
/** Import old sizes once. A corrupt record must never prevent the workbench from booting. */
function readPrefs():Preferences {
  try {
    const stored=JSON.parse(localStorage.getItem(record)||'null');
    if (stored && typeof stored==='object') return preferences(stored);
  } catch { /* Try the original values below. */ }
  return preferences({left:localStorage.getItem('zh.v2.leftW'),right:localStorage.getItem('zh.v2.rightW'),
    open:localStorage.getItem('zh.v2.right')==='1',collapsed:localStorage.getItem('zh.v2.left')==='0'});
}

/** Adapt the existing layout interface so shortcuts, panel links and the desktop badge keep their owners. */
function activate(app:HTMLElement) {
  const legacy=H.layout;
  const lifetime=new AbortController();
  const {signal}=lifetime;
  let review:ReturnType<typeof mount>|undefined;
  let resize:ResizeObserver|undefined;
  let pages:MutationObserver|undefined;
  const shield=document.createElement('button');
  try {
    if (!getComputedStyle(document.documentElement).getPropertyValue('--trutina-css').trim()) return false;
    const prefs=readPrefs();
    const sidebar=byId('sidebar'), pane=byId('panel'), center=byId('center');
    const chat=byId('chat-view');
    const scroller=byId('chat-scroll');
    const opener=byId('btn-open-left'), closer=byId('btn-collapse-left'), right=byId('btn-toggle-right');
    const badge=byId('build-fingerprint'), conn=byId('conn'), closePanel=byId('btn-close-right');
    const handles={left:byId('resize-left'),right:byId('resize-right')};
    let focus=false, drawerOpen=false, previous:HTMLElement|null=null;
    let geometry=measure(app.clientWidth,prefs);
    /** Persist deliberate changes only. */
    function save() {
      try { localStorage.setItem(record, JSON.stringify(prefs)); } catch { /* Keep this window usable. */ }
    }
    /** Render tracks from a single measurement, including the full hit width of each divider. */
    function draw() {
      const open=prefs.open&&!chat.hidden;
      const pinned=H.state?.pinned && !chat.hidden;
      geometry=measure(app.clientWidth,{...prefs,open},focus&&open);
      const {left,right:width,overlay,drawer,max,leftMax}=geometry;
      if (!drawer) drawerOpen=false;
      const expanded = drawer ? drawerOpen : left>48;
      const covered = overlay || drawerOpen;
      // The compact rail still has a footer. Only a fully hidden drawer needs the header.
      const anchor = expanded || left === 48 ? conn : opener;
      if (badge.previousElementSibling!==anchor) anchor.after(badge);
      app.style.setProperty('--left-w',left+'px');
      app.style.setProperty('--right-w',width+'px');
      app.style.setProperty('--left-gap',drawer?'0px':'8px');
      app.style.setProperty('--right-gap',overlay||!open?'0px':'8px');
      app.classList.toggle('right-open',open);
      app.classList.toggle('left-closed',!expanded);
      app.classList.toggle('review-overlay',overlay);
      app.classList.toggle('review-focus',focus);
      app.classList.toggle('drawer-open',drawerOpen);
      app.classList.toggle('rail',left===48);
      app.classList.toggle('review-limit',open&&!overlay&&width===max);
      shield.hidden=!covered;
      center.inert=covered;
      sidebar.inert=!drawerOpen&&(overlay||(!expanded&&drawer));
      pane.inert=!open||drawerOpen;
      opener.hidden=expanded;
      for (const button of [opener,closer]) button.setAttribute('aria-expanded',String(expanded));
      right.setAttribute('aria-pressed',String(open));
      right.setAttribute('aria-expanded',String(open));
      right.setAttribute('aria-controls','panel');
      for (const side of ['left','right'] as const) {
        const handle=handles[side];
        handle.inert=covered||(side==='left'?!expanded:!open);
        handle.setAttribute('aria-valuemin',side==='left'?'200':'320');
        handle.setAttribute('aria-valuemax',String(side==='left'?Math.max(200,leftMax):max));
        handle.setAttribute('aria-valuenow',String(side==='left'?Math.max(left,200):Math.max(width,320)));
      }
      // An overlay covers only the chat window. Keep both the title and the full draft visible.
      if (overlay&&!focus) {
        const viewport=scroller.getBoundingClientRect();
        app.style.setProperty('--review-top',viewport.top+'px');
        app.style.setProperty('--review-bottom',Math.max(0,innerHeight-viewport.bottom)+'px');
      }
      if (pinned) scroller.scrollTop=scroller.scrollHeight;
    }
    /** Store the focused control before expanding, then restore it and the existing scroll surface. */
    function setFocus(value:boolean) {
      if (value) previous=document.activeElement as HTMLElement;
      focus=value;
      draw();
      if (!value && previous?.isConnected) previous.focus({preventScroll:true});
    }
    review=mount(Review,{target:closePanel.parentElement!,anchor:closePanel,props:{toggle:setFocus}});
    const layout={
      leftOpen:()=>geometry.drawer ? drawerOpen : geometry.left>48,
      rightOpen:()=>prefs.open&&!chat.hidden,
      toggleLeft(open=!layout.leftOpen(), persist=true) {
        if (focus) review!.focusReview(false);
        if (geometry.drawer) {
          if (open) H.composer.dismissPopups();
          drawerOpen=open;
        } else {
          prefs.collapsed=!open;
          if (open && geometry.leftMax<prefs.left) prefs.open=false;
          if (persist) save();
        }
        draw();
        (open ? byId('search') : opener).focus({preventScroll:true});
      },
      closeNarrowLeft() {
        if (!drawerOpen) return false;
        layout.toggleLeft(false);
        return true;
      },
      toggleRight(open=!prefs.open,persist=true) {
        if (chat.hidden) return;
        if (focus) review!.focusReview(false);
        drawerOpen=false;
        prefs.open=open;
        draw();
        if (persist) save();
        if (open) {
          H.panels?.refresh(true);
          if (geometry.overlay) closePanel.focus();
        } else { H.panels?.closePreview(); right.focus({preventScroll:true}); }
      }
    };
    /** Escape should leave review before reaching the global stop shortcut. */
    function dismiss() {
      if (drawerOpen) layout.toggleLeft(false);
      else if (focus) review!.focusReview(false);
      else if (geometry.overlay) layout.toggleRight(false);
    }
    shield.type='button';
    shield.className='review-shield';
    shield.setAttribute('aria-label','返回对话');
    shield.addEventListener('click',dismiss,{signal});
    app.append(shield);
    window.addEventListener('keydown',event=>{
      if (event.key!=='Escape'||event.defaultPrevented||event.isComposing||(!focus&&!drawerOpen&&!geometry.overlay)) return;
      if (document.querySelector(':popover-open,dialog[open]')) return;
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    },{capture:true,signal});
    opener.addEventListener('click',()=>layout.toggleLeft(true),{signal});
    closer.addEventListener('click',()=>layout.toggleLeft(false),{signal});
    right.addEventListener('click',()=>layout.toggleRight(),{signal});
    for (const side of ['left','right'] as const) {
      const handle=handles[side];
      const maximum=()=>side==='left'?geometry.leftMax:geometry.max;
      const minimum=side==='left'?200:320;
      let id:number|null=null, frame=0, requested=0;
      /** Apply at most one geometry update per frame. */
      function paint() {
        frame=0;
        prefs[side]=Math.round(Math.max(minimum,Math.min(maximum(),requested)));
        draw();
      }
      /** End capture even when the mouse leaves the window before pointerup. */
      function finish() {
        if (id===null) return;
        const old=id;
        id=null;
        if (frame) {cancelAnimationFrame(frame);paint();}
        if (handle.hasPointerCapture(old)) handle.releasePointerCapture(old);
        document.body.classList.remove('resizing');
        handle.classList.remove('dragging');
        save();
      }
      handle.title='拖动调整，方向键微调，双击恢复默认';
      handle.addEventListener('pointerdown',e=>{
        if (e.button!==0||id!==null) return;
        e.preventDefault();
        handle.setPointerCapture(e.pointerId);
        id=e.pointerId;
        handle.classList.add('dragging');
        document.body.classList.add('resizing');
      },{signal});
      handle.addEventListener('pointermove',e=>{
        if (e.pointerId!==id) return;
        const rect=app.getBoundingClientRect();
        requested=(side==='left'?e.clientX-rect.left:rect.right-e.clientX)-4;
        if (!frame) frame=requestAnimationFrame(paint);
      },{signal});
      for (const type of ['pointerup','pointercancel','lostpointercapture']) handle.addEventListener(type,finish,{signal});
      window.addEventListener('blur',finish,{signal});
      handle.addEventListener('keydown',e=>{
        if (!['ArrowLeft','ArrowRight','Home','End'].includes(e.key)) return;
        e.preventDefault();
        prefs[side]=adjust(side,geometry[side],maximum(),e.key,e.shiftKey);
        draw();save();
      },{signal});
      handle.addEventListener('dblclick',()=>{prefs[side]=side==='left'?232:328;draw();save();},{signal});
    }
    document.documentElement.dataset.presentation='v1';
    H.layout=layout;
    resize=new ResizeObserver(draw);
    resize.observe(app);
    resize.observe(scroller);
    pages=new MutationObserver(()=>{
      if (chat.hidden && focus) review!.focusReview(false);
      draw();
      if (layout.rightOpen()) H.panels?.refresh(true);
    });
    pages.observe(chat,{attributes:true,attributeFilter:['hidden']});
    draw();
    const artifacts=byId('btn-artifact-library');
    artifacts.addEventListener('click',()=>library('library'),{signal});
    artifacts.hidden=false;
    mount(GraphStudio,{target:chat,props:{H,chat}});
    return true;
  } catch (error) {
    lifetime.abort();
    resize?.disconnect();
    pages?.disconnect();
    shield.remove();
    if (review) void unmount(review);
    H.layout=legacy;
    delete document.documentElement.dataset.presentation;
    console.warn('呈现层未启用，继续使用原视图',error);
    return false;
  }
}
const seen=new Set<string>();
/** Add review controls only to materialized text previews. */
function reviewFile(target:HTMLElement,identity:string) {
  const patch=target.querySelector<HTMLElement>('.patch');
  if (!patch || target.querySelector('.file-tools')) return;
  target.closest('details')?.classList.toggle('reviewed',seen.has(identity));
  mount(FileTools,{target,anchor:patch,props:{target,identity,seen}});
}
const dashboards=new WeakMap<HTMLElement,ReturnType<typeof mount>>();
/** Keep one dashboard instance per active mission surface without subscribing again. */
function dashboard(target:HTMLElement,rows:unknown[]) {
  if (!dashboards.has(target)) dashboards.set(target,mount(Dashboard,{target}));
  dashboards.get(target)!.update(rows);
}
/** A hidden menu item has no screen coordinates after its popover closes. */
function anchor(control:HTMLElement) {
  return control.closest('#composer-tools') ? byId('btn-composer-tools') : control;
}
/** Keep typing local until bootstrap has supplied the authoritative conversation settings. */
function ready() {
  return !document.documentElement.dataset.presentation || H.state?.settings!=null;
}
H.presentation={activate,reviewFile,activity,dashboard,library,anchor,ready};
