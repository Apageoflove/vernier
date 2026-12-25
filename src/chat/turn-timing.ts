import type { StepUsage, Turn, TurnBlock } from './types.ts';

type Phase = 'approval' | 'tool' | 'launch' | 'queue' | 'model';
export type TurnTiming = Record<Phase | 'total' | 'unknown',number> & { partial:boolean; check?:number; paused?:number };

/** Wall time, in milliseconds. An interval belongs to one category only, even with
 * parallel calls. Approval coverage takes precedence. TTFT includes server work. */
export function turnTiming(turn:Pick<Turn,'startedAt'|'endedAt'|'blocks'|'status'|'intervals'>,
  steps:Pick<StepUsage,'at'|'llmMs'>[],now=Date.now()):TurnTiming | undefined {
  const start=Date.parse(turn.startedAt);
  const end=turn.endedAt ? Date.parse(turn.endedAt) : turn.status==='running' ? now : NaN;
  if (!Number.isFinite(start)||!Number.isFinite(end)||end<start) return;
  const totals:TurnTiming={total:end-start,approval:0,tool:0,launch:0,queue:0,model:0,unknown:0,partial:false};
  type Interval = Phase | 'paused' | 'check';
  const events:Array<{time:number;phase:Interval;delta:number}>=[];
  function interval(phase:Interval,from:number,to:number) {
    if (!Number.isFinite(from)||!Number.isFinite(to)||to<from) { totals.partial=true; return; }
    if (to<=start || from>=end || from===to) return;
    events.push({time:Math.max(from,start),phase,delta:1},{time:Math.min(to,end),phase,delta:-1});
  }
  function collect(blocks:TurnBlock[]){
    for(const b of blocks){
      if (b.kind==='subagent') collect(b.childTurns);
      if (b.kind==='approval') {
        interval('approval',Date.parse(b.requestedAt??''),b.decision==='pending'&&turn.status==='running'?end:Date.parse(b.decidedAt??''));
      }
      // The parent spans all dependencies. Only its actual foreground calls consume tool time.
      if (b.kind!=='tool' || b.status==='denied' || b.name==='run_commands') continue;
      const dispatched=Date.parse(b.dispatchedAt??'');
      const done=b.status==='running'&&turn.status==='running'?end:Date.parse(b.endedAt??'');
      interval('queue',Date.parse(b.startedAt),dispatched);
      if (b.name==='powershell'||b.name==='bash') {
        const ready=Date.parse(b.readyAt??'');
        interval('launch',dispatched,ready);
        interval('tool',ready,done);
      } else interval('tool',dispatched,done);
    }
  }
  collect(turn.blocks);
  for (const item of turn.intervals??[]) interval(item.phase,Date.parse(item.start),Date.parse(item.end));
  for(const step of steps) {
    if (step.llmMs==null) {totals.partial=true;continue;}
    const at=Date.parse(step.at);
    interval('model',at-step.llmMs,at);
  }
  const active={paused:0,approval:0,tool:0,launch:0,queue:0,model:0,check:0};
  const priority=Object.keys(active) as Interval[];
  let last=start;
  for(const {time,phase,delta} of events.sort((a,b)=>a.time-b.time)){
    const current=priority.find(key=>active[key]>0)??'unknown';
    totals[current]=(totals[current]??0)+time-last;
    active[phase]+=delta;
    last=time;
  }
  totals.total-=totals.paused??0;
  totals.unknown+=end-last;
  return totals;
}
