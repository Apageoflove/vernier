// Typed boundary for the conversation's memory inspector and per-turn inclusion history.
export type SourceHost={api:{memorySource(id:string,ref:string):Promise<{seq:number;type:string;ts:string}>}};
export type MemoryView={
  conversationId:string;enabled:boolean;retrieval?:{mode:string;degraded?:boolean};
  lastInjection:null|{
    bytes?:number;budgetBytes?:number;scopes:{scope:string;bytes?:number;budgetBytes?:number}[];
    entries:{scope:string;text:string;sourceRef?:string;switchKey?:string}[];
  }
};
export type HistoryView={
  conversationId:string;controls:{key:string;label:string;enabled:boolean}[];
  turn:null|{id:string;disabled:string[];rows:{seq:number;source:string;entry?:string;agentId:string;bytes?:number;tokens:number}[]}
};
export type MemoryHost=SourceHost&{
  state:{currentId:string|null};settings:{open(section:string):void};
  api:{
    conversationMemory(id:string):Promise<MemoryView>;
    conversationMemory(id:string,method:'PATCH',body:{enabled:boolean}):Promise<unknown>;
    conversationInjections(id:string,turn?:string):Promise<HistoryView>;
    setInjection(id:string,key:string,enabled:boolean):Promise<unknown>
  }
};
/** Bind every displayed record to its original owner and reject mismatched or incomplete envelopes. */
export async function receipt(H:MemoryHost,id:string,history:boolean,turn?:string){
  if(history){
    const data=await H.api.conversationInjections(id,turn);
    if(data.conversationId!==id||!Array.isArray(data.controls)||(turn&&data.turn&&data.turn.id!==turn))
      throw Error('注入记录与所选轮次不匹配');
    return {history:data};
  }
  const data=await H.api.conversationMemory(id);
  if(data.conversationId!==id||typeof data.enabled!=='boolean')throw Error('会话记忆响应无效');
  const snapshot=data.lastInjection;
  if(snapshot!==null&&(!snapshot||!Array.isArray(snapshot.entries)||!Array.isArray(snapshot.scopes)))throw Error('缺少实发注入详情');
  const options=snapshot?.entries.some(row=>row.switchKey)?await H.api.conversationInjections(id):null;
  if(options&&options.conversationId!==id)throw Error('注入开关与所选会话不匹配');
  return {memory:data,disabled:new Set(options?.controls.filter(row=>!row.enabled).map(row=>row.key))};
}
