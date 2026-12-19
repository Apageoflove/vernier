// Project a turn into a short, safe timeline, leaving all tool payloads with the original renderer.
type Step = {kind:string; id:string; status?:string; name?:string; agentType?:string; decision?:string;
  change?:{path?:string}; startedAt?:number|string; endedAt?:number|string};
type Turn = {id:string; conversationId:string; status:string; blocks:Step[]};

/** Wire events carry ISO dates. Local previews may already have numeric timestamps. */
function elapsed(step:Step) {
  const from=typeof step.startedAt==='string'?Date.parse(step.startedAt):step.startedAt;
  const to=typeof step.endedAt==='string'?Date.parse(step.endedAt):step.endedAt;
  return from!=null&&to!=null&&Number.isFinite(to-from)?Math.max(0,to-from):null;
}

/** Derive display facts only from the current turn and never present completion as verification. */
export function activity(turn:Turn) {
  const steps=turn.blocks.filter(b=>['tool','subagent'].includes(b.kind));
  const failures=steps.filter(b=>['denied','error','failed','killed'].includes(b.status||'')).length;
  const approvals=turn.blocks.filter(b=>b.kind==='approval'&&b.decision==='pending').length;
  const files=turn.blocks.filter(b=>b.kind==='change'&&b.change?.path)
    .map(b=>({id:b.id,path:b.change!.path!}));
  return {steps:steps.map(b=>({name:b.agentType||b.name||'子任务',status:b.status,
      duration:elapsed(b)})),
    files,approvals,failures,urgent:approvals>0||failures>0||turn.status==='error'};
}
