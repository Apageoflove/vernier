// Typed boundary between the chat client and existing workbench business actions.
import type { Turn, Card } from './chat-model.ts';
import type { activity } from './flow.ts';
export type Context={turnId?:string;conversationId?:string;running?:boolean;agentPanel?:boolean;nested?:boolean;process?:boolean};
export type Features={expertCards?:boolean;clarifyButtons?:boolean;deliverySummary?:boolean;turnReview?:boolean};
export type Media={i:number;name:string;kind:string;src:string|null;caption:string;poster?:string;frames?:{src:string;atSec:number}[]};
export type Research={status:string;question:string;candidates:{title:string;rationale:string}[];
  tasks:{status:string;task:{role:string}}[];plans:{version:number;digest:string;markdown:string}[]};
export type Lesson={id:string;text:string;status:string};
type Conversation={id:string;origin?:string;title?:string};
type AssistantInfo={settings?:{codingAccess?:'off'|'summary'|'full'}};
export type Handoff={id:string;prompt:string;project:string;conversationId:string};
type MemoryUpdate={action:string;target:'user'|'memory';text:string;pending?:boolean};
export type Listing={runs:{runId:string;role:string;settlement?:{outcome:string;actualCostMicros?:number}}[];
  preservedWriters?:string[];retryActions?:Record<string,{trigger:string;tier:string;modelId:string}>};
type Fact={event?:{seq:number;eventId:string};[field:string]:unknown};
type FactList={items:Fact[];omitted?:number};
export type Why={schemaVersion:number;turnId:string;conversationId:string;launch:Fact;projectRules?:Fact;
  result:Fact&{provenance:{journal:Fact['event']}};expertRoutes?:FactList;dispatches:FactList;routes:FactList;injections:FactList;
  usage:{steps:FactList;totals?:Fact&{costs:{amount:number;currency:string;estimated?:boolean}[]}}};
export interface Host {
  state:{turns:Turn[];currentId:string;convs:Map<string,Conversation>;settings?:{features?:Features};models?:{id:string}[];pinned?:boolean};
  ui:{openTools:Set<string>};icon(name:string,cls?:string):SVGElement;
  fmt:{span(start?:string,end?:string|null):number;dur(ms:number):string;num(n:number):string;dir(path:string):string;base(path:string):string};
  panels:{projectPath?(raw:string):string;openArtifact?(raw:string,download?:boolean):void;show(name:string):void;showAgent(id:string,turnId?:string):void;showChange(turnId:string|undefined,id:string):void;showTurnReview(id:string,turnId:string):void};
  assistant?:{active():boolean;readonly info:AssistantInfo|null;refresh():Promise<AssistantInfo|null>;setMode(mode:'coding',opts:{keep:true}):void};
  assistantLogic?:{isAssistant(conv:Conversation):boolean;isMirror(conv:Conversation):boolean;
    memoryUpdates(turn:Turn):MemoryUpdate[];handoffs(turn:Turn):Handoff[]};
  settings:{open(page:string):void};
  actions:{patchCurrent?(change:{permission:string}):Promise<void>;newChat(project?:string):void;open(id:string):Promise<void>;retry(t:Turn):void;undo(t:Turn):void;isLastTurn?(t:Turn):boolean;continueTurn(t:Turn,fallback?:boolean):void;
    messageAction(t:Turn,mode:string,id?:string):void;answerQuestion(ctx:Context,id:string,answer:string):void;
    decidePlan(t:Turn,action:string):void;showPlan(id:string,turnId:string):void};
  api:import('./session-receipts.ts').SourceHost['api']&{approval(id:string,d:string):Promise<unknown>;why(id:string,turnId:string):Promise<Why>;
    confirmAssistantWatch(body:{turnId:string;blockId:string}):Promise<{nextRunAt?:string;timeZone?:string}>;
    research(id:string,run:string):Promise<Research>;researchDecide(id:string,run:string,action:string,digest:string,proof:unknown):Promise<unknown>;
    supervisor(id:string):Promise<Listing>;supervisorHandoff(id:string,run:string):Promise<{conversationId:string}>;
    supervisorRetry(id:string,run:string,tier:string):Promise<unknown>;conversation(id:string):Promise<{conversation:Conversation}>;
    videoFile(path:string):Promise<Blob>;videoDecision(body:Record<string,string>):Promise<Pick<Card<'video_preview'>,'decision'>>;
    videoLessons(args:{conversationId:string;slug:string}):Promise<Lesson[]>;
    videoLessons(args:{conversationId:string;slug:string;id:string;decision:string}):Promise<Lesson>};
  project():string;projects?:{bar():Node;chooseOther():Promise<void>};motif?:{working():Node;scale():Node;orbit():Node};
  composer:{scopeInfo?(scope?:string):{hint:string;label:string}|null;focus():void;setText(text:string):void;isEmpty():boolean};
  sessionMemory:{open():void;openInjections(id:string):void};
  presentation?:{activity(turn:Turn):ReturnType<typeof activity>};faultReplay?:{control?(t:Turn):Node|null};showTurnWhy?:boolean;
  attach:{formatDuration(seconds:number):string};lightbox(media:Media[],index:number):void;
  copy(text:string):unknown;confirm(opts:{title:string;body:string;ok:string}):Promise<boolean>;toast(message:string,level:string):void;
  planReviewState(t:Turn):string;questionAnswerPending(ctx:Context,id:string):boolean;
}
/** Surface errors as text, including non-Error values thrown by host adapters. */
export function message(e:unknown){return e instanceof Error?e.message:String(e);}
/** Keep automated and watch history free of manual send/edit controls. */
export function readOnly(H:Host,id:string){return /^(?:automation:|assistant:watch:)/.test(H.state.convs?.get(id)?.origin??'');}
/** Integrate a host-owned control without taking over its event handlers. */
export function external(node:HTMLElement,create:()=>Node|null|undefined){
  const child=create();
  if(child) node.append(child);
}
