// Frame-coalesced text painting with per-turn invalidation and no shared block ID namespace.
import type {Block,Turn} from './chat-model.ts';
/** Batch text deltas without delaying final or non-text updates. */
export function paints(patch:(t:Turn,b:Block)=>void,request:(f:FrameRequestCallback)=>number=requestAnimationFrame,cancelFrame:(id:number)=>void=cancelAnimationFrame){
 const pending=new Map<Turn,Set<string>>();
 let last=new WeakMap<Turn,Map<string,number>>(),raf:number|undefined;
 function cancel(t:Turn,id?:string){
  const set=pending.get(t);
  if(id===undefined){pending.delete(t);last.delete(t)}
  else{set?.delete(id);if(!set?.size)pending.delete(t);last.get(t)?.delete(id)}
 }
 /** Re-read current content, never replay the stale delta captured before an authoritative update. */
 function flush(now:number){
  raf=undefined;
  for(const [turn,items] of pending){
   let times=last.get(turn);if(!times){times=new Map();last.set(turn,times)}
   for(const id of items){
    if(now-(times.get(id)??-Infinity)<100)continue;
    times.set(id,now);items.delete(id);
    const b=turn.blocks.find(row=>row.id===id);if(b)patch(turn,b);
   }
   if(!items.size)pending.delete(turn);
  }
  if(pending.size)raf=request(flush);
 }
 return {cancel,queue(turn:Turn,id:string){
  let set=pending.get(turn);if(!set){set=new Set();pending.set(turn,set)}
  set.add(id);raf??=request(flush);
 },reset(){if(raf!==undefined)cancelFrame(raf);raf=undefined;last=new WeakMap();pending.clear()}};
}
