import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRetroSection, type RetroEntry } from '../../src/chat/insights/retro.ts';
import type { InsightsDeps } from '../../src/chat/insights/index.ts';
import { createEventBus, openChatStore } from '../../src/chat/store.ts';
import type { ChatSettings, Conversation, Turn } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';

test('repeated cutoffs yield one scoped review with no prompt or silent promotion', async t => {
  const runtime = mkdtempSync(join(tmpRoot, 'insights-retro-'));
  const store = openChatStore(runtime);
  const bus = createEventBus();
  const at = new Date().toISOString();
  const conversation: Conversation = {
    id: 'c-retro', title: 'Regression', project: runtime, modelId: null, mode: 'chat', permission: 'auto-edit',
    thinking: 'medium', pinned: false, archived: false, origin: 'user', createdAt: at, updatedAt: at,
    lastStatus: 'error', unread: false,
  };
  store.saveConversation(conversation);
  const turn: Turn = { id: 't-retro', conversationId: conversation.id, userText: 'Check changes', attachments: [],
    modelId: null, status: 'error', blocks: [], usage: null, startedAt: at, endedAt: at, undone: false };
  store.saveTurn(turn);
  const retro = createRetroSection({ runtime, store, bus, settings: () => ({ learning: { memory: true } }) as ChatSettings,
    models: {} as InsightsDeps['models'], engine: {} as InsightsDeps['engine'], skills: () => [] });
  retro.start!();
  t.after(() => { retro.close!(); store.db.close(); rmSync(runtime, { recursive: true, force: true }); });
  turn.userText='hidden!';
  turn.status='incomplete';
  turn.textPoint={version:1,block:'a',chars:5,digest:'abc',binding:'xyz',segments:1};
  turn.blocks=[{kind:'notice',id:'notice:truncated-output',text:'hidden!'}];
  const view=()=>retro.get!(new URLSearchParams()) as {entries:RetroEntry[],patterns:{turns:string[]}[]};
  for (const [i,id] of ['one','two','three'].entries()){
    bus.emit({type:'turn',turn:{...turn,id,conversationId:i===1?'other':conversation.id,
      endedAt:new Date(Date.parse(at)+i*3600000).toISOString()}});
    if(i<2)assert.equal(view().patterns.length,0);
  }
  assert.deepEqual(view().patterns,[{entryId:view().entries[0]!.id,turns:['three','one'],proposal:view().entries[0]!.next}]);
  assert.doesNotMatch(JSON.stringify(view()),/hidden!/);
  assert.ok(view().entries.every(e=>!e.promoted && e.memoryId===null));
});
