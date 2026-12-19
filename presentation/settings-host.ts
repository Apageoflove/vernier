// Workbench boundaries consumed by the Svelte settings dialog and its independent forms.
import type {Conversation,Flash,Patch,Policy,Preferences,Save} from './settings-state.ts';
import type {Check,ConnectionError,Diagnostic,Metadata,Preview,Provider,Templates} from './settings-provider.ts';

export type Agent={name:string;model?:string;description:string;source:string;tools?:string[];modelHint?:string;enabledByDefault:boolean};
export type CatalogModel={id:string;label:string;source?:string;providerId:string};
export type Resource={id:string;name:string;revision:number;archived?:boolean;data:Patch};
export type Snapshot={items:Resource[];defaults?:Patch;item?:Resource};
export type StorageInfo={runtime:string;enabled:boolean;bytes:Record<string,number>;archived:{id:string;title:string;updatedAt:string;expired:boolean}[]};
export type ProxySettings={mode:string;url:string;magpie:boolean};
export type ProxyInfo={setting:ProxySettings;system:{source:string;server:string}};
export type Controller={init():void;open(name?:string,focus?:string):void;close():void;isOpen():boolean;onEvent(ev:{type:string}):void;syncDeliveryToggles():void};
export interface SettingsHost {
  state:{settings:Preferences|null;models:CatalogModel[];turns?:{blocks?:{kind:string;agentType?:string;abilities?:{name:string}[]}[]}[];agents?:Agent[];version?:string;protectedRootsFloor?:string[];
    currentId?:string|null;convs:Map<string,Conversation>};
  settings?:Controller;
  api:{
    bootstrap():Promise<{settings:Preferences}>;
    settings(patch:Patch,base?:Patch):Promise<Preferences>;
    settingsResource?(action:string,body:Patch):Promise<Snapshot>;
    storage(input?:Patch):Promise<StorageInfo>;
    supervisorMode(id:string,body?:{enabled:boolean}):Promise<{enabled:boolean}>;
    supervisorWriterGrant(id:string,body?:Patch):Promise<{revision:number|null;paths:string[]}>;
    supervisorPolicy(body?:Patch):Promise<{revision:number|null;policy:Policy}>;
    providers():Promise<{providers:Provider[];templates:Templates}>;
    refreshModels():Promise<{models:CatalogModel[];error?:string}>;
    deleteProvider(id:string):Promise<{providers:Provider[]}>;
    saveProvider(data:Patch):Promise<{providers:Provider[]}>;
    testProvider(id:string):Promise<{ok:boolean;detail?:string;models?:string[]}>;
    checkProvider(data:Patch):Promise<Check>;
    diagnoseProvider(data:Patch,id:string):Promise<Diagnostic>;
    normalizeProvider(url:string,api:string):Promise<Preview>;
    providerModels(data:Patch,fetch:boolean):Promise<{models:Metadata[];error?:ConnectionError;fetched:number}>;
    proxy():Promise<ProxyInfo>; saveProxy(settings:ProxySettings):Promise<ProxyInfo>;
  };
  fmt:{num(n:number):string};composer:{sync():void;focus():void;isEmpty():boolean};
  panels:{refresh():void};presentation:{library(mode:'settings'):void};
  plugins?:{show():void};key():string;applyAppearance():void;refreshDeliverySettings():void;
  toast(text:string,level?:string):void;
  confirm(options:{title:string;body:string;ok:string;danger?:boolean}):Promise<boolean>;
}
export type Page={H:SettingsHost;settings:Preferences;save:Save;flash:Flash;dirty:(flag:boolean)=>void;version:number};
