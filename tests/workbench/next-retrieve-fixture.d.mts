// Types for the isolated Svelte fixture. A host is populated by its installer after bootstrap.
import type {TestContext} from 'node:test';
import type {ChatSettings} from '../../src/chat/types.ts';
import type {Controller,CatalogModel,Agent} from '../../presentation/settings-host.ts';
import type {Conversation,Patch,Preferences} from '../../presentation/settings-state.ts';
type FixtureWindow<Host extends object> = Window & typeof globalThis & {H?:Host;props?:object};

interface State {
  currentId:string;
  settings:Preferences;
  models:CatalogModel[];
  agents:(Pick<Agent,'name'|'source'>&Partial<Agent>)[];
  convs:Map<string,Conversation>;
}
interface SettingsRuntime {
  state:State;
  settings:Controller;
  current?():Conversation|null;
  presentation?:object;
}
interface SettingsProps {
  settings?:Preferences|ChatSettings;
  kind?:string;title?:string;hint?:string;capture?:()=>Patch;
}
interface Transport {
  settings?(patch:Preferences,base:Patch):Promise<Preferences>;
  settingsResource?(action:string,body:Patch&{kind:string}):Promise<object>;
  insightsGet?():Promise<unknown>;
  supervisorPolicy?(patch?:Patch):Promise<object>;
}
interface SettingsView {
  d:Document;
  w:FixtureWindow<SettingsRuntime>;
  H:SettingsRuntime;
  state:State;
  calls:{patch:Preferences;base?:Patch}[];
  notes:string[];
  tick():Promise<void>;
  find<T extends HTMLElement=HTMLElement>(selector:string):T|null;
  button(label:string,root?:ParentNode):HTMLButtonElement|undefined;
  fire(el:Element,type:string):boolean;
  enter(el:HTMLInputElement|HTMLTextAreaElement|HTMLSelectElement,value:string,type?:string):void;
}

export function browser<Host extends object=object>(t:TestContext,html?:string,hash?:string):{w:FixtureWindow<Host>;d:Document};
export function bundle(entry:string):Promise<string>;
export function parse(source:string,options:{modern:true}):{fragment:unknown};
export function compile(source:string,options:object):{js:{code:string};warnings:readonly {message:string}[]};
export function settingsView(t:TestContext,component:string|null,props?:SettingsProps,api?:Transport):Promise<SettingsView>;
