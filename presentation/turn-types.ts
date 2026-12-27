// DOM and data contracts shared by Svelte clients and strict Node tests, with no runtime dependencies.
export type RelayInfo={modelId?:string|null;ids:string[];successors:string[];
  total:number;images:number;risky:boolean;pinned:boolean};
export type RewindInfo={
  turnIds?:string[];
  files:{via:string;path:string;turnId?:string;before?:string|null;after?:string|null;edits?:import('./chat-model.ts').Change[]}[];
  omissions:{path?:string;reason:string;blocking?:boolean}[];
  conflicts:string[];
  pending?:{checkpoint:string}|null;
};
export type RewindChoice={following:number;hasFiles:boolean};
export type RequirementStatus='open'|'in_progress'|'done'|'blocked'|'dropped-by-user';
export type Acceptance='accepted'|'outdated'|'pending'|'unverified';
export type Requirement={
  id:string;kind?:'paragraph-coverage'|'requirement';status:RequirementStatus;text:string;
  turnId:string|null;sourceMessageId:string|null;quote?:string;evidence?:string;revision?:number;
  specEvidence?:{taskId:string;acceptanceState:Acceptance;runId?:string}[];
};
export type RequirementEdit={id:string;status:RequirementStatus;evidence:string;text?:string};
export type Mutate=(...args:['POST',{text:string},HTMLButtonElement]|['PATCH',RequirementEdit,HTMLButtonElement])=>void;
export type Locate=(turnId:string)=>void;
type Body={body:HTMLElement;dispose():Promise<void>};
export interface TurnViews {
  rewind(preview:RewindInfo,choice?:RewindChoice):Body&{view:{revertFiles():boolean}};
  relay(info:RelayInfo):Body;
  fallback(ids:string[],current?:string|null,preferred?:string|null):Body&{view:{selected():string}};
  ledger(items:Requirement[],mutate:Mutate,locate:Locate):Body;
}
