// Explicit allowlists keep credentials, endpoints, runtime history and old identities out of copies.
type Resource = Record<string,any>;

/** Copy only public model configuration. A provider must supply a fresh address and credentials. */
export function providerCopy(source:Resource) {
  return {name:source.name+' 副本',template:source.template,api:source.api,enabled:false,
    apiKey:'',headers:{},baseUrl:'',nativeVideo:!!source.nativeVideo,
    models:(source.models||[]).map((model:Resource)=>({
      id:model.id,label:model.label,manual:true,contextWindow:model.contextWindow,
      maxOutputTokens:model.maxOutputTokens,vision:model.vision,video:model.video,
      toolCall:model.toolCall,reasoning:model.reasoning
    }))};
}

/** Duplicate ordinary jobs as disabled conversation drafts. Host-managed watches stay under their owner. */
export function cronCopy(source:Resource) {
  if (source.assistantWatch || source.maus || source.releaseSourceId) return null;
  return {name:source.name+' 副本',prompt:source.prompt,schedule:source.schedule,timeZone:source.timeZone,
    enabled:false,project:source.project,modelId:source.modelId,access:source.access,
    overlap:source.overlap,timeoutMinutes:source.timeoutMinutes,deliver:'conversation'};
}
