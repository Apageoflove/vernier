// Serialize settings mutations and restrict restores and policy updates to explicit, validated fields.
export type Patch=Record<string,unknown>;
export type Preferences=Patch & {
  language?:string; theme?:string; fontSize?:number; sendKey?:string; permission?:string; shell?:string; defaultModelId?:string|null;
  engine?:{turnBudgetTokens?:number;[key:string]:unknown}; composer?:{whileRunning?:string}; steer?:{pendingApproval?:string};
  compaction?:{enabled?:boolean;thresholdPercent?:number}; features?:Record<string,boolean>;
  protectedRoots?:string[];commandAllowlist?:string[];
  subagents?:{enabled?:boolean;verifyGate?:boolean;maxParallel?:number;models?:Record<string,string>;agents?:Record<string,boolean>};
};
export type Save=(patch:Patch)=>Promise<Preferences>;
export type PreferenceEdit=(base:Preferences)=>Preferences;
type EditorState={draft:Preferences;confirmed:Preferences;pending:boolean;blocked:boolean};

/** Serialize intentions rather than stale copies of the full role maps. On conflict keep the remaining edits local. */
export function preferenceQueue(initial:Preferences,save:Save,update:(view:EditorState)=>void,fail:(e:unknown)=>void){
  let confirmed=structuredClone(initial),pending=false,blocked=false;
  const edits:PreferenceEdit[]=[];
  /** Rebuild the optimistic form without carrying a refused edit into a later request. */
  function render(){
    let draft=confirmed;
    for(const edit of edits){
      const patch=edit(draft),previous=draft.subagents;
      draft={...draft,...patch};
      if(patch.subagents)draft.subagents={...previous,...patch.subagents};
    }
    update({confirmed,draft,pending,blocked});
  }
  /** Re-evaluate the next change only after the host acknowledges its predecessor. */
  async function drain(){
    pending=true;render();
    while(edits.length){
      try{confirmed=await save(edits[0](confirmed));}
      catch(e){
        fail(e);
        if(conflict(e)){blocked=true;break;}
      }
      edits.shift();
      if(edits.length)render();
    }
    pending=false;render();
  }
  return (edit:PreferenceEdit)=>{
    edits.push(edit);
    if(pending||blocked)render();else void drain();
  };
}

export type Flash=(message:string,error?:boolean)=>void;
export type Policy={mode:string;modelAllowlist:string[];tierModels:Record<string,string>;modelFamilies?:Record<string,string>;
  maxParallel:number;sessionTokenLimit:number;childDurationMs:number;costCeilingUSD:number|null};
export type Conversation={id:string;origin?:string;project?:string;title?:string};
export const sections=[['general','通用'],['models','模型'],['voice','语音输入'],['usage-center','用量中心'],['permissions','权限'],['agents','子代理'],
  ['supervisor','监督策略'],['learning','学习与记忆'],['skills','技能'],['hooks','钩子'],['cron','定时任务'],['bot','机器人'],['storage','存储'],['about','关于']] as const;

/** Normalize a thrown API response, including plain errors crossing renderer realms. */
export function message(error:unknown) {
  return error && typeof error==='object' && 'message' in error ? String(error.message) : '读取或保存失败';
}
/** Compare conflict status without assuming a specific HTTP implementation. */
export function conflict(error:unknown) {
  return !!error && typeof error==='object' && 'status' in error && error.status===409;
}
/** A queued write advances only the fields it acknowledged, never a different window's unseen values. */
export function editorQueue(initial:Preferences,write:(patch:Patch,original:Patch)=>Promise<Preferences>):Save {
  const base=structuredClone(initial);
  let tail=Promise.resolve();
  return patch=>{
    const fields=Object.keys(patch);
    const pending=tail.then(async()=>{
      const saved=await write(patch,Object.fromEntries(fields.map(field=>[field,base[field]])));
      for(const key of fields)base[key]=structuredClone(saved[key]);
      return saved;
    });
    tail=pending.then(()=>undefined,()=>undefined);
    return pending;
  };
}
const labels:Record<string,string>={theme:'主题',fontSize:'字号',sendKey:'发送方式','composer.whileRunning':'运行中发送',
  'engine.turnBudgetTokens':'单轮预算','compaction.enabled':'自动压缩','compaction.thresholdPercent':'压缩阈值'};
const names:Record<string,string>={dark:'深色',light:'浅色',system:'跟随系统',true:'开',false:'关',steer:'引导',queue:'排队'};
/** Only these preference leaves are restorable, regardless of what a snapshot contains. */
export function generalDiff(current:Patch,target:Patch,scope='') {
  const patch:Patch={},lines:string[]=[];
  for(const [path,label] of Object.entries(labels)){
    const [group,leaf]=path.split('.');
    if(scope && scope!==path && scope!==group)continue;
    const before=leaf?(current[group] as Patch)?.[leaf]:current[group];
    const after=leaf?(target[group] as Patch)?.[leaf]:target[group];
    if(after===undefined||before===after)continue;
    lines.push(label+'　'+(names[String(before)]??before??'默认')+' → '+(names[String(after)]??after));
    if(leaf)patch[group]={...(patch[group] as Patch),[leaf]:after};
    else patch[group]=after;
  }
  return {patch,lines};
}
/** Resolve a current, user-controlled project only. */
export function codingConversation(state:{currentId?:string|null;convs:Map<string,Conversation>}) {
  const row=state.currentId&&state.convs.get(state.currentId);
  return row&&row.project&&(!row.origin||row.origin==='user')?row:null;
}
/** Trim non-empty lines used by the model allowlist and its family mapping. */
export function lines(text:string){return text.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);}
/** Keep tier selection and family claims verifiable against an explicit model list. */
export function policyBody(input:Policy,allow:string,families:string){
  const ids=lines(allow);
  if(ids.length>256||ids.some(id=>id==='inherit'||id.length>200||/[\s\p{Cc}\p{Cf}]/u.test(id)))throw Error('请填写最多 256 个有效的完整模型 ID。');
  if(Object.values(input.tierModels).some(id=>id!=='inherit'&&!ids.includes(id)))throw Error('每个档位必须跟随对话模型，或选择白名单中的模型。');
  const pairs=lines(families).map(s=>s.split(/\s+/));
  if(new Set(pairs.map(row=>row[0])).size!==pairs.length||pairs.some(([id,family,extra])=>!ids.includes(id)||extra!==undefined||!family||!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(family)))
    throw Error('请每行填写一个不同的白名单模型 ID 和有效的模型族名称。');
  return {policy:{mode:input.mode,tierModels:{...input.tierModels},modelAllowlist:[...new Set(ids)],
    ...(pairs.length?{modelFamilies:Object.fromEntries(pairs)}:{}),maxParallel:Number(input.maxParallel),
    sessionTokenLimit:input.sessionTokenLimit,childDurationMs:input.childDurationMs,costCeilingUSD:input.costCeilingUSD??null}};
}
/** Preserve the spelling of each non-blank writer path for the host validator. */
export function writerPaths(text:string){
  const paths=text.split(/\r?\n/).filter(s=>s.trim());
  if(paths.length>32||paths.some(s=>s.length>256))throw Error('最多可填写 32 条路径，每条最多 256 个字符。');
  return paths;
}
