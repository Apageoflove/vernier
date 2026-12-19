// Timeline ownership, frame scheduling and the single inline editor are shared by both workbench layouts.
import {flushSync,mount,unmount} from 'svelte';
import type {Block,Turn,Attachment} from './chat-model.ts';
import {paints} from './stream-paints.ts';
import StreamList from './StreamList.svelte';
import StreamEdit from './StreamEdit.svelte';
type Branch={id:string;text?:string;hidden?:boolean};
export type Frame={mode:'loading'|'fatal'|'error'|'chat';items:HTMLElement[];conversation?:string;earlier?:number;text?:string;branches?:Branch[]};
export type Preview={revision:string;files:{path:string;via:string}[];omissions:{path?:string;reason:string;blocking?:boolean}[];conflicts:string[];pending?:{checkpoint:string}};
export interface StreamHost{
 state:{currentId:string|null;turns:Turn[];limit:number;pinned:boolean;settings?:{sendKey?:string};branchOptions?:{id:string;versions?:Branch[]}};
 current():{id:string}|undefined;renderTurn(turn:Turn):HTMLElement;renderEmpty():HTMLElement;
 patchBlock(node:HTMLElement|undefined,t:Turn,b:Block,o?:{streaming:boolean}):void;
 api:{rewind(id:string,req:Record<string,unknown>):Promise<{conflicts:string[]}>;replay(id:string):Promise<unknown>};
 actions:{open(id:string):Promise<void>;messageAction(turn:Pick<Turn,'id'|'conversationId'>,action:string):void};
 composer:{bindInlineEdit(a:HTMLTextAreaElement,items:Attachment[]):{dispose():void;hasAttachments():boolean;payload():unknown}};
 toast(msg:string,kind:string):void;alertList(title:string,hint:string,items:string[]):void;reload():void;
}
type Edit={id:string;messageId:string;target:HTMLDivElement;view:ReturnType<typeof StreamEdit>};
/** The application owns conversation data. Only this controller changes the timeline. */
export function timeline(H:StreamHost,chat:HTMLElement,scroll:HTMLElement){
 const S=H.state,nodes=new Map<string,HTMLElement>();
 let editing:Edit|undefined;
 const text=paints((t,b)=>{if(t.conversationId===S.currentId)H.patchBlock(nodes.get(t.id),t,b,{streaming:true})});
 const list=flushSync(()=>mount(StreamList,{target:chat,props:{H,more}}));
 /** Preserve viewport offset when revealing an older slice. */
 function more(){
  const before=scroll.scrollHeight-scroll.scrollTop;
  S.limit+=200;S.pinned=false;render();scroll.scrollTop=scroll.scrollHeight-before;
 }
 function status(mode:'fatal'|'error'|'loading',message:string){
  text.reset();nodes.clear();closeEditor();flushSync(()=>list.update({mode,text:message,items:[]}));
 }
 /** Preserve the same Svelte editor and composition across a replayed turn. */
 function attach(){
  if(!editing)return;
  const bubble=nodes.get(editing.id)?.querySelector<HTMLElement>('[data-message-id="'+CSS.escape(editing.messageId)+'"]');
  if(!bubble||bubble===editing.target.parentElement)return;
  bubble.classList.add('editing');bubble.append(editing.target);
 }
 function closeEditor(){
  if(!editing)return;
  const {target,view}=editing;editing=undefined;
  target.parentElement?.classList.remove('editing');void unmount(view);target.remove();
 }
 function edit(turn:Turn,messageId:string,input:Record<string,unknown>,view:Preview){
  if(editing?.view.sending()||S.currentId!==turn.conversationId)return;
  if(editing?.messageId===messageId&&editing.id===turn.id){editing.view.focus();return}
  const bubble=nodes.get(turn.id)?.querySelector<HTMLElement>('[data-message-id="'+CSS.escape(messageId)+'"]');
  if(!bubble)return;
  closeEditor();
  const target=document.createElement('div');target.className='message-revision';
  bubble.classList.add('editing');bubble.append(target);
  const props={H,turn,messageId,input,view,close:closeEditor,active:()=>editing?.target===target};
  editing={id:turn.id,messageId,target,view:mount(StreamEdit,{target,props})};flushSync();
 }
 /** Keep unchanged articles mounted and keyed while authoritative snapshots replace their data. */
 function render(changed?:Turn){
  const conversation=H.current()?.id;
  const branches=conversation&&S.branchOptions?.id===conversation?S.branchOptions.versions?.filter(v=>v.hidden):[];
  const earlier=Math.max(0,S.turns.length-S.limit),rows=conversation?S.turns.slice(earlier):[];
  const previous=changed?new Map(nodes):undefined;
  nodes.clear();
  for(const turn of rows){
   const node=turn===changed?undefined:previous?.get(turn.id);
   nodes.set(turn.id,node??H.renderTurn(turn));
  }
  const items=nodes.size?[...nodes.values()]:[H.renderEmpty()];
  flushSync(()=>list.update({mode:'chat',items,conversation,earlier,branches}));attach();
 }
 function replace(turn:Turn,previous?:Turn){
  if(previous)text.cancel(previous);
  if(nodes.has(turn.id)||!previous)render(turn);
 }
 function block(turn:Turn,b:Block){
  text.cancel(turn,b.id);H.patchBlock(nodes.get(turn.id),turn,b);attach();
 }
 function delta(turn:Turn,ev:{blockId:string;delta?:string}){
  let b=turn.blocks.find(b=>b.id===ev.blockId);
  if(!b){b={kind:'text',id:ev.blockId,text:''};turn.blocks.push(b);block(turn,b)}
  if(b.kind!=='text'&&b.kind!=='thinking')return;
  b.text=(b.text||'')+(ev.delta||'');text.queue(turn,b.id);
 }
 return {nodes,render,replace,block,delta,edit,closeEditor,status,reset:text.reset};
}
