// Narrow contracts for the existing workbench commands used by the Svelte composer.
import type {Payload} from './composer-document.ts';
import type {Model} from './composer-media.ts';

export type Delivery='steer'|'followUp';
export type Message={id:string; kind:string;text:string};
export type Turn={id:string;conversationId:string;hidden?:boolean;messages?:Message[];userText?:string;
  status:string;operatorPause?:string;modelId?:string;usage?:{contextTokens?:number};endedAt?:string};
export type QueueEntry={id:string;conversationId:string;mode:Delivery;text:string;attachments:Payload[];status:string;while?:string};
type Options={autoRoute?:string;modelId?:string|null;permission?:string;thinking?:string;project?:string};
export type Conversation=Options&{id:string;origin?:string;
  compaction?:{status:string;at:string;reason:string;tokensBefore?:number;estimatedTokensAfter?:number;attempts?:number;successes?:number};
  compactionPolicy?:{modelId:string;enabled:boolean;percent:number;effectiveWindow?:number;thresholdTokens?:number;paused?:boolean}};
type Settings=Options&{defaultModelId?:string;sendKey?:string;composer?:{whileRunning?:string};
  compaction?:{enabled?:boolean;thresholdPercent?:number};features?:{queueBar?:boolean}};
export type Suggestion={name?:string;description?:string;template?:string;path?:string;kind?:string};
export type Guidance={learning:boolean;routing:string;grants:Grant[];candidates:Grant[]};
type Grant={id:string;tool:string;command:string};
type Optimization={modelId:string;maxTokens:number;reason:string|null;text:string|null;
  usage?:{totalTokens:number;input:number;cacheRead:number;cacheWrite:number;output:number}};
export type Host={
  attach?:Pick<typeof import('./composer-media.ts'),'processImage'|'processVideo'>;
  state:{currentId:string|null;turns:Turn[];draft:Options;settings?:Settings;models:Model[];agents?:import('./agent-mentions.ts').RoleHint[];commands?:Suggestion[];convs:Map<string,Conversation>};
  current():Conversation|null; project():string|null; running():boolean; key():string;
  assistant?:{active():boolean;lockedReason(conv:Conversation|null):string;placeholder():string};
  automation?:{isActive():boolean}; turnScopeReason?(text:string):string;
  presentation?:{ready?():boolean;anchor?(control:HTMLElement):HTMLElement};
  sessionMemory?:{open():void;onConversationChange(id:string|null):void};stats?:{sync():void;state?:{id:string|null;summary:import('../src/chat/types.ts').ConversationUsage|null;live?:{tokensPerSecond?:number}|null}};
  fmt:{base(path:string):string;num(n:number):string};
  settings:{open(section:string):void};plugins?:{show():void};view:{render():void};panels:{reset():void};
  projects:{choose(current:string|null):Promise<string|null>;
    dropEntries(data:DataTransfer):{folders:string[];unknownFolders:number;files:File[]};
    onFolderDrop(folders:string[],from:string,unknownCount:number):Promise<void>};
  toast(message:string,level?:string,options?:{ms?:number;action?:{label:string;run():void}}):void;
  pushLayer(close:()=>void):()=>void;place(panel:HTMLElement,anchor:HTMLElement,options:{side:string;gap:number;align?:string}):void;
  icon(name:string,cls?:string):Node;base64Url(data:string,mime:string):string;
  lightbox(items:object[],index:number,actions:{onRemove?(i:number):void;onClose():void}):void;
  api:{
    usage(id:string):Promise<import('../src/chat/types.ts').ConversationUsage>;
    usageRequests(id:string):Promise<import('./usage-view.ts').RequestData>;
    skillSettings(path:'skills/route-preview',body:object):Promise<{selected:{name:string}[]}>;
    skillSettings(path:'prompt-optimize',body:object):Promise<Optimization>;
    skillSettings(path:'prompt-optimize/validate',body:object):Promise<{reason:string|null}>;
    suggest(project:string,query:string):Promise<{files:Suggestion[]}>;
    steerQueue(id:string,signal:AbortSignal):Promise<{entries:QueueEntry[]}>;
    editSteer(id:string,entry:string,patch:object):Promise<{entry:QueueEntry}>;
    withdrawSteer(id:string,entry:string):Promise<{ok:boolean}>;
    reorderSteer(id:string,entries:string[]):Promise<{moved:boolean}>;
    projectGuidance(id:string,change?:object):Promise<Guidance>;revokeSessionGrants(id:string):Promise<void>
  };
  actions:{patchCurrent(change:Options):Promise<void>;send(text:string,attachments:Payload[],delivery:Delivery|undefined,
    excluded:string[],scope:string|undefined,onCreated:(id:string)=>void):Promise<void>;
    abort():void;compact():void;undoLast():void;rememberProject(path:string):void;newChat(project?:string|null):void};
};
/** Resolve the explicit draft or conversation model before the application default. */
export function modelId(H:Host) {return (H.current?.()||H.state.draft).modelId||H.state.settings?.defaultModelId;}
/** Normalize thrown API errors for alerts without rendering markup. */
export function message(error:unknown){return error instanceof Error?error.message:String(error);}
