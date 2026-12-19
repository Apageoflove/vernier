// Register disposable Svelte dialog bodies. The application owns all decisions and API calls.
import {flushSync,mount,unmount,type Component} from 'svelte';
import type {Host} from './chat-host.ts';
import TurnRewind from './TurnRewind.svelte';
import TurnRelay from './TurnRelay.svelte';
import TurnFallback from './TurnFallback.svelte';
import TurnLedger from './TurnLedger.svelte';
import type {TurnViews} from './turn-types.ts';

/** H.confirm moves the single root into its dialog. Read choices before releasing the Svelte instance. */
function render<P extends Record<string,unknown>,E extends Record<string,unknown>>(component:Component<P,E>,props:P){
  const target=document.createElement('div');
  const view=flushSync(()=>mount(component,{target,props}));
  const body=target.firstElementChild;
  if(!(body instanceof HTMLElement)||target.childElementCount!==1){
    void unmount(view);
    throw new Error('确认内容需要一个根元素');
  }
  return {body,view,dispose:()=>unmount(view)};
}

/** Expose the same set of view factories to both workspace layouts. */
export function installTurnViews(H:Host):TurnViews{
  const turnViews:TurnViews={
    rewind:(preview,choice)=>render(TurnRewind,{preview,choice}),
    relay:info=>render(TurnRelay,{info}),
    fallback:(ids,current,preferred)=>render(TurnFallback,{ids,current,preferred}),
    ledger:(items,mutate,locate)=>render(TurnLedger,{H,items,mutate,locate})
  };
  Object.assign(H,{turnViews});
  return turnViews;
}
