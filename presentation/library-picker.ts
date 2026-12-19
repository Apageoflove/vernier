// Reserve only host-confirmed library selections for one idle send in their original project.
import {flushSync,mount} from 'svelte';
import LibraryPicker from './LibraryPicker.svelte';

type Conversation = {id:string; origin?:string; project?:string};
export type Scope = Readonly<{sessionId:string; project:string}>;
type Choice = Scope & {readonly libraryIds:readonly string[]};
type FileName = {libraryId:string; filename:string};
export type LibraryHost = {
  current():Conversation|null|undefined;
  running():boolean;
  assistant?:{active():boolean};
  automation?:{isActive():boolean};
  api:{
    knowledge(action:null,body:{sessionId:string}):Promise<{projectId:string; items:{libraryId:string}[]}>;
    knowledge(action:'attachment',body:{sessionId:string; libraryIds:readonly string[]}):Promise<{
      sessionId:string; projectId:string; libraryIds:string[]; files:FileName[]; truncated?:boolean;
    }>;
  };
};

/** A session id alone cannot authorize a selection after a project move. */
function matches(scope:Scope,conversation?:Conversation|null){
  return conversation?.origin==='user' && scope.sessionId===conversation.id && scope.project===conversation.project;
}

/** Keep per-conversation choices out of reactive proxies so acknowledgements compare by identity. */
function drafts(H:LibraryHost,chatView:HTMLElement){
  const saved=new Map<string,Choice>();
  const pending=new WeakMap<Choice,Choice>();
  /** Hidden or running conversations cannot open the editor or acquire a ticket. */
  function eligible(){
    const c=H.current();
    return c?.origin==='user'&&c.id&&c.project&&!chatView.hidden&&!H.running()&&!H.assistant?.active()&&!H.automation?.isActive()
      ? {sessionId:c.id,project:c.project}:undefined;
  }
  /** Drop a choice even when the conversation change arrived while another chat was visible. */
  function verify(c?:Conversation|null){
    if(!c)return;
    const choice=saved.get(c.id);
    if(choice&&!matches(choice,c))saved.delete(c.id);
  }
  /** Return the current attachment and the editor's permission to change it. */
  function current(){
    verify(H.current());
    const scope=eligible();
    const choice=scope&&saved.get(scope.sessionId);
    return {scope:choice&&pending.has(choice)?undefined:scope,choice};
  }
  /** Apply or reset only if the same draft is still available. */
  function stage(scope:Scope,ids?:readonly string[]){
    const now=current().scope;
    if(!now||now.sessionId!==scope.sessionId||now.project!==scope.project)return;
    if(ids===undefined)saved.delete(scope.sessionId);
    else saved.set(scope.sessionId,Object.freeze({...scope,libraryIds:Object.freeze([...ids])}));
  }
  /** Each attempt gets a distinct frozen ticket, including retries of a refused send. */
  function adapter(refresh:()=>void){
    return {
      beginSend(delivery?:string){
        if(delivery!==undefined)return;
        const {choice}=current();
        if(!choice)return;
        if(pending.has(choice))throw Error('知识栏目正在随消息发送，请稍候。');
        const ticket=Object.freeze({...choice});
        pending.set(choice,ticket);
        refresh();
        return ticket;
      },
      libraryIdsForSend(ticket:Choice|undefined,conversation:Conversation){
        if(ticket===undefined)return;
        const choice=saved.get(ticket.sessionId);
        if(!choice||pending.get(choice)!==ticket||!matches(ticket,conversation)||!matches(ticket,H.current())||!eligible()){
          throw Error('知识栏目对应的会话已变更，请核对后重试。');
        }
        return ticket.libraryIds;
      },
      finishSend(ticket:Choice|undefined,accepted:boolean){
        if(!ticket)return;
        const choice=saved.get(ticket.sessionId);
        if(!choice||pending.get(choice)!==ticket)return;
        pending.delete(choice);
        if(accepted===true)saved.delete(ticket.sessionId);
        refresh();
      }
    };
  }
  return {current,stage,verify,remove:(id:string)=>saved.delete(id),adapter};
}

export type LibraryDraft=ReturnType<typeof drafts>;
const installed=new WeakSet<LibraryHost>();
/** Install once, immediately after Composer has mounted its tools popover. */
export function installLibraryPicker(H:LibraryHost){
  if(installed.has(H))return;
  const menu=document.getElementById('composer-tools'),plus=document.getElementById('btn-composer-tools');
  const chat=document.getElementById('chat'),chatView=document.getElementById('chat-view');
  if(!menu||!plus||!chat||!chatView)throw Error('缺少知识栏目入口');
  const draft=drafts(H,chatView);
  const view=flushSync(()=>mount(LibraryPicker,{target:menu,anchor:menu.querySelector('#chip-project')??undefined,
    props:{H,draft,menu,plus,chat,chatView}}));
  Object.assign(H,{knowledgeAttachment:draft.adapter(view.reconcile)});
  installed.add(H);
}
