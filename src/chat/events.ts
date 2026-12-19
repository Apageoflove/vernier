import type { ChatEvent, EventBus } from './types.ts';
import { randomUUID } from 'node:crypto';
import { journalEvent, openJournal, replaySession, sessionOf, type JournalEvent } from './journal.ts';

export interface ReplayableEventBus extends EventBus {
  since(seq: number): ChatEvent[];
  replay(session: string): JournalEvent[];
  readonly lastSeq: number;
  readonly generation: string;
  readonly replayFloor: number;
}

/** Legacy SSE snapshots remain bounded; historical replay exposes only the journal projection. */
export function createEventBus(options: { capacity?: number; runtime?: string; db?: import('node:sqlite').DatabaseSync; origin?: (id: string) => string | null | undefined } = {}): ReplayableEventBus {
  const capacity = Math.max(1, Math.floor(options.capacity ?? 2000));
  const parents = new Map<string,string>();
  // The writer already validates the full log. Keep just the records needed for startup recovery.
  let compact = options.runtime && options.db ? new Map<string,JournalEvent[]>() : undefined;
  const journal = options.runtime ? openJournal(options.runtime,row => {
    parents.set(row.session_id,row.event_id);
    if(compact&&row.visibility==='session'&&(row.type==='compaction_start'||row.type==='compaction_end')){
      const list=compact.get(row.session_id)??[];
      list.push(row);compact.set(row.session_id,list);
    }
  },options.db) : null;
  let seq = journal?.seq ?? 0;
  const ring: {event:ChatEvent; row:JournalEvent}[] = [];
  let start = 0;
  const ordered = () => start ? [...ring.slice(start),...ring.slice(0,start)] : ring;
  const listeners = new Set<(event: ChatEvent) => void>();
  return {
    takeCompactionLog(runtime){
      if(runtime!==options.runtime)return undefined;
      const snapshot=compact;compact=undefined;
      return snapshot;
    },
    generation: randomUUID(),
    get replayFloor() { return ring.length ? ring[start]!.row.seq - 1 : seq; },
    emit(event) {
      const session = sessionOf(event) ?? '';
      const origin = event.type === 'conversation' ? event.conversation.origin : session && options.origin?.(session);
      const mode = origin?.split(':')[0] || 'coding';
      const row = journalEvent(event,seq+1,session,parents.get(session) ?? null, mode === 'user' ? 'coding' : mode);
      journal?.append(row);
      if(row.type==='compaction_start'||row.type==='compaction_end')compact=undefined;
      parents.set(session,row.event_id);
      seq = row.seq;
      const numbered = ('payload' in event ? {...event,payload:row.payload,seq} : {...event,seq}) as ChatEvent;
      const entry = {event:numbered,row};
      if (ring.length < capacity) ring.push(entry);
      else { ring[start] = entry; start = (start+1)%capacity; }
      for (const listener of [...listeners]) {
        try { listener(numbered); } catch { /* isolate subscribers */ }
      }
    },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    since(after) { return ordered().filter(e=>e.row.seq>after).map(e=>e.event); },
    replay(session) {
      return options.runtime ? replaySession(options.runtime,session) : ordered().map(e=>e.row).filter(r=>r.session_id===session && r.visibility==='session');
    },
    get lastSeq() { return seq; },
  };
}
