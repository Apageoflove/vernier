// Install the Svelte chat views before the shared event stream starts.
import {flushSync,mount,unmount,type Component} from 'svelte';
import type {Context,Host,Why} from './chat-host.ts';
import {agentStatus,argSummary,countPatch,patchPreview,turnText,verificationLabels,
  type Block,type Card,type Change,type Item,type Options,type Turn} from './chat-model.ts';
import ChatTurn from './ChatTurn.svelte';
import ChatEmpty from './ChatEmpty.svelte';
import ChatBlock from './ChatBlock.svelte';
import ChatMarkdown from './ChatMarkdown.svelte';
import ChatCopy from './ChatCopy.svelte';
import ChatParts from './ChatParts.svelte';
import ChatWhy from './ChatWhy.svelte';
import {agentSteps} from './ChatAgent.svelte';

type Root=Element|null|undefined;
type TurnView={node:HTMLElement;view:ReturnType<typeof ChatTurn>};
type Agent=Card<'subagent'>;
const installed=new WeakSet<Host>();

/** Keep the host's synchronous element-returning API while Svelte owns every view and listener. */
export function installChat(H:Host){
  if(installed.has(H)) return;
  installed.add(H);
  H.ui??={openTools:new Set()};
  H.ui.openTools??=new Set();
  const turns=new Map<string,TurnView>();
  const articles=new WeakMap<Element,TurnView['view']>();
  const panels=new WeakMap<Element,ReturnType<typeof ChatBlock>>();
  const releases=new WeakMap<Element,()=>void>();
  let dock:ReturnType<typeof ChatParts>|undefined;
  let dockSnapshot='';
  // History expansion moves the same articles synchronously. Only dispose roots still detached
  // after all moves, so scroll anchoring, keyboard focus, and disclosure state survive pagination.
  const observer=new MutationObserver(records=>{
    for(const record of records) for(const node of record.removedNodes){
      if(!(node instanceof Element)||node.isConnected) continue;
      releases.get(node)?.();
      for(const root of node.querySelectorAll('[data-chat-mount]')) releases.get(root)?.();
    }
  });
  observer.observe(document.body,{subtree:true,childList:true});

  /** The host moves roots out of the detached target. Svelte delegates their events to the document. */
  function render<P extends Record<string,unknown>,E extends Record<string,unknown>>(component:Component<P,E>,props:P,cleanup?:()=>void){
    const target=document.createElement('div');
    const view=flushSync(()=>mount(component,{target,props}));
    const nodes=Array.from(target.children) as HTMLElement[];
    const node=nodes[0];
    if(!node) throw Error('Missing chat view root');
    const dispose=()=>{
      if(!releases.has(node)||nodes.some(n=>n.isConnected)) return;
      for(const n of nodes) releases.delete(n);
      cleanup?.();
      void unmount(view);
    };
    for(const n of nodes){
      n.dataset.chatMount='';
      releases.set(n,dispose);
    }
    return {node,nodes,view};
  }
  /** Preserve controls when a feature switch changes the element kind or expert disclosure. */
  function update(node:HTMLElement,view:TurnView['view'],turn:Turn){
    const active=document.activeElement;
    const evidence=node.querySelector<HTMLDetailsElement>('.verification-evidence');
    const focused=active instanceof HTMLElement&&node.contains(active);
    const agent=focused?active.closest<HTMLElement>('.agent-card')?.dataset.blockId:undefined;
    const summary=focused&&evidence?.contains(active);
    const overview=focused&&active.matches('.delivery-overview');
    const open=evidence?.open;
    flushSync(()=>view.update(turn));
    const next=node.querySelector<HTMLDetailsElement>('.verification-evidence');
    if(next&&next!==evidence&&open!==undefined) next.open=open;
    if(!focused) return;
    let restore:HTMLElement|null=active;
    if(!node.contains(active)){
      if(summary) restore=next?.querySelector('summary')??node.querySelector('.turn-foot .foot-actions button');
      else if(overview) restore=node.querySelector('button.delivery-overview,.change-card');
      else if(agent){
        const card=Array.from(node.querySelectorAll<HTMLElement>('.agent-card')).find(row=>row.dataset.blockId===agent);
        restore=card?.querySelector('.expert-open')??card??null;
      }
    }
    const focus=()=>{if(restore?.isConnected&&document.activeElement===document.body) restore.focus({preventScroll:true});};
    focus();
    queueMicrotask(focus);
  }
  /** The host owns the 200-turn window. Reuse visible keyed articles across snapshots and prepends. */
  function renderTurn(turn:Turn){
    const key=JSON.stringify([turn.conversationId,turn.id]);
    const existing=turns.get(key);
    if(existing){
      update(existing.node,existing.view,turn);
      return existing.node;
    }
    const {node,view}=render(ChatTurn,{H,initial:turn},()=>{
      if(turns.get(key)?.node===node) turns.delete(key);
      articles.delete(node);
    });
    turns.set(key,{node,view});
    articles.set(node,view);
    return node;
  }
  /** Side panels may request a single block without a surrounding article. */
  function renderBlock(b:Block,ctx:Context={}){
    const {node,view}=render(ChatBlock,{H,b,ctx,features:{...H.state.settings?.features}},()=>{panels.delete(node);});
    panels.set(node,view);
    return node;
  }
  /** Resolve only the article supplied by the host, never another conversation's matching block id. */
  function patch(root:Root,apply:(view:TurnView['view'])=>void){
    const view=root&&articles.get(root);
    if(view) flushSync(()=>apply(view));
  }
  /** Avoid an unnecessary reactive update for each unrelated token event. */
  function updateTodoDock(items:Item[],phase=''){
    const parent=document.getElementById('chat-view');
    if(!parent) return;
    const snapshot=JSON.stringify([items,phase]);
    if(!dock||!document.getElementById('todo-dock')){
      const mounted=render(ChatParts,{H,part:'dock',items,phase},()=>{if(dock===mounted.view) dock=undefined;});
      dock=mounted.view;
      parent.prepend(mounted.node);
    }else if(snapshot!==dockSnapshot) flushSync(()=>dock?.update(items,phase));
    dockSnapshot=snapshot;
  }
  Object.assign(H,{
    renderTurn,renderBlock,updateTodoDock,countPatch,patchPreview,argSummary,turnText,agentSteps,verificationLabels,AGENT_STATUS:agentStatus,
    renderEmpty:()=>render(ChatEmpty,{H}).node,
    markdown:(text:string)=>render(ChatMarkdown,{H,text}).node,
    copyButton:(getText:()=>string,label='复制')=>render(ChatCopy,{H,getText,label}).node,
    patchView:(change:Change,options:Options={})=>render(ChatParts,{H,part:'patch',change,options}).node,
    counts:(change:Change)=>change.previewState?null:render(ChatParts,{H,part:'counts',change}).node,
    pathLabel:(path:string)=>render(ChatParts,{H,part:'path',path}).node,
    todoList:(items:Item[])=>render(ChatParts,{H,part:'list',items}).node,
    todoFlow:(items:Item[])=>render(ChatParts,{H,part:'flow',items}).node,
    whySummary:(data:Why)=>render(ChatWhy,{H,data}).node,
    agentModelFacts:(agent:Agent,tag:'p'|'div'='div',expert=false)=>
      tag==='div'&&!agent.modelId&&!agent.modelSource&&agent.status==='running'&&!(expert&&agent.responseModel)?[]:
        render(ChatParts,{H,part:'models',agent,tag,expert}).nodes,
    expertCardEnabled:(b:Agent)=>H.state.settings?.features?.expertCards===true&&!b.id.startsWith('supervisor:'),
    patchExpertCard(root:Root,b:Agent,ctx:Context){
      const view=root&&panels.get(root);
      if(!view||!root?.classList.contains('expert-card')) return false;
      flushSync(()=>view.patch(b,ctx));
      return true;
    },
    patchBlock:(root:Root,t:Turn,b:Block,options:{streaming?:boolean}={})=>patch(root,view=>view.patchBlock(t,b,options.streaming)),
    patchFooter:(root:Root,t:Turn)=>patch(root,view=>view.update(t)),
    patchQuestionPending:(root:Root,id:string,value:boolean)=>patch(root,view=>view.question(id,value)),
    patchPlanReview:(root:Root,t:Turn)=>patch(root,view=>view.patchPlan(t)),
    patchDeliverySettings(root:Root,t:Turn){
      const view=root&&articles.get(root);
      if(root instanceof HTMLElement&&root.isConnected&&view) update(root,view,t);
    }
  });
}
