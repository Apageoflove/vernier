/** A local health consumer of bounded event counters. It never retains a payload or an identity. */
import type {ExtensionDefinition} from '../runtime/extension-host.ts';
import type {ReplayableEventBus} from './events.ts';

const visible = new Set(['turn','notification','approval','expert_routed','run_recovered','bot','tool_finished','model_routed']);

/** Keep one cursor per bus instance. Report missing history instead of inferring it. */
export function observationSink(bus: ReplayableEventBus) {
  let cursor = 0, gaps = 0, online = false;
  const counts:Record<string,number> = Object.create(null);
  /** Accept only non-private, enumerated event names and monotonic sequence numbers. */
  function consume(event:{type:string;seq?:number;visibility?:string}) {
    if (event.seq === undefined || !Number.isSafeInteger(event.seq) || event.seq<=cursor) return;
    cursor = event.seq;
    if (event.visibility !== 'private' && visible.has(event.type)) counts[event.type]=(counts[event.type]??0)+1;
  }
  const definition:ExtensionDefinition={
    id:'local-observation',kind:'observability',
    start(scope) {
      if (cursor<bus.replayFloor) gaps++;
      for (const event of bus.since(cursor)) consume(event);
      scope.onEvent(consume);
      online=true;
      scope.onDispose(()=>{online=false;});
    },
  };
  return {definition,snapshot:()=>({online,gaps,cursor,counts:{...counts}})};
}
