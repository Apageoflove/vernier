// One short-lived owner for the open conversation. No background subscription or persistent secrets.
import { safeError, type Snapshot } from './library-model.ts';

export type Command='configure'|'remove'|'propose'|'approve'|'cancel'|'reconcile';
export type Client={
  isolated:(action:string,body:Record<string,unknown>)=>Promise<unknown>;
  libraryFile:(conversationId:string,id:string)=>Promise<Blob>;
};

/** Reconcile from authoritative state after every command, including a rejected optimistic edit. */
export function session(conversationId:string,api:Pick<Client,'isolated'>,
  accept:(data:Snapshot)=>void,fail:(message:string)=>void) {
  let epoch=0,closed=false,writing=false,active=false;
  let timer:ReturnType<typeof setTimeout>|undefined;
  /** Invalidate outstanding reads before starting a new operation or disposing the dialog. */
  function invalidate(){clearTimeout(timer);return ++epoch;}
  /** A slow read never queues another poll or replaces the result of a more recent command. */
  async function refresh(){
    if(closed||writing||!conversationId) return;
    const token=invalidate();
    try {
      const state=await api.isolated('state',{conversationId}) as Snapshot;
      if(token!==epoch) return;
      if(!Array.isArray(state.profiles)||!Array.isArray(state.jobs)||!Array.isArray(state.artifacts)||
        typeof state.offline!=='boolean'||state.jobs.some(job=>job.conversationId!==conversationId)) throw Error();
      active=state.jobs.some(job=>job.state==='running'||job.state==='cancelling');
      accept(state);
    } catch(error) {
      if(token===epoch) fail(safeError(error));
    } finally {
      if(token===epoch&&active) timer=setTimeout(refresh,2000);
    }
  }
  /** Never replay a write on network failure; the next state read may already contain it. */
  async function write(action:Command,body:Record<string,unknown>) {
    if(closed||writing||!conversationId) return false;
    writing=true;invalidate();
    let ok=false;
    try {
      await api.isolated(action,{...body,conversationId});
      ok=true;
    } catch(error) {
      if(!closed) fail(safeError(error));
    } finally {
      writing=false;
      await refresh();
    }
    return ok&&!closed;
  }
  /** Stop the timer synchronously, even when the host still has pending responses. */
  function close(){closed=true;invalidate();}
  return {refresh,write,close};
}
