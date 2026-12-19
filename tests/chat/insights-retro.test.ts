import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRetroSection, type RetroEntry } from '../../src/chat/insights/retro.ts';
import type { InsightsDeps } from '../../src/chat/insights/index.ts';
import { createEventBus, openChatStore } from '../../src/chat/store.ts';
import type { ChatSettings, Conversation, Turn } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';

test('retro deduplicates completed failure events and submits one reviewed memory proposal', async t => {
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
  bus.emit({ type: 'turn', turn });
  bus.emit({ type: 'turn', turn });
  const list = (filter: string) => (retro.get!(new URLSearchParams({ filter })) as { entries: RetroEntry[] }).entries;
  assert.equal(list('open').length, 1);
  const [entry] = list('open');
  const proposal = await retro.post!('promote', { id: entry!.id }) as RetroEntry & { memoryStatus: string };
  assert.equal(proposal.memoryStatus, 'proposed');
  assert.ok(proposal.memoryId);
  const replay = await retro.post!('promote', { id: entry!.id }) as RetroEntry;
  assert.equal(replay.memoryId, proposal.memoryId);
  assert.equal(list('open').length, 0);
  assert.equal(list('promoted').length, 1);
});
