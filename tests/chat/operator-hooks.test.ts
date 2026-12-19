// Check local hook history against real session events, hidden turns and revoked project access.
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { tmpRoot } from '../helpers/platform.ts';
import { openChatStore } from '../../src/chat/store.ts';
import { journalEvent, openJournal } from '../../src/chat/journal.ts';
import { skillSettings } from '../../src/chat/skill-settings.ts';
import { approveHooks, runHooks } from '../../src/chat/user-hooks.ts';

test('hook history needs a visible local session and exposes only its own safe outcomes', async t => {
  const base = mkdtempSync(join(tmpRoot, 'operator-hooks-'));
  const runtime = join(base, 'runtime'), project = join(base, 'a'), other = join(base, 'b');
  for (const dir of [runtime, project, other]) mkdirSync(dir);
  const store = openChatStore(runtime);
  t.after(() => store.db.close());
  let denied: string[] = [];
  const api = skillSettings(runtime, store, () => denied);
  const log = openJournal(runtime, () => {});
  const date = new Date().toISOString();
  let seq = 0;
  for (const id of ['current', 'neighbour', 'elsewhere', 'hidden', 'undone', 'archived', 'remote']) {
    const conversationId = ['hidden', 'undone'].includes(id) ? 'current' : id;
    const directory = id === 'elsewhere' ? other : project;
    store.saveConversation({ id: conversationId, title: 'private', project: directory, mode: 'chat', permission: 'ask',
      origin: id === 'remote' ? 'bot:telegram' : 'user', modelId: null, pinned: false, archived: id === 'archived',
      unread: false, thinking: 'off', createdAt: date, updatedAt: date, lastStatus: 'idle' });
    store.saveTurn({ id, conversationId, userText: 'private', modelId: null, attachments: [], status: 'done', usage: null,
      startedAt: date, endedAt: date, undone: id === 'undone', hidden: id === 'hidden',
      blocks: [{ kind: 'question', questionId: id, id, learning: true, question: 'private', answer: 'private' },
        { kind: 'notice', id: 'notice:verify-gate', text: 'private' }] });
    log.append(journalEvent({ type: 'hook_fired', conversationId, payload: { turnId: id, hook: 'ToolLoop',
      outcome: 'pause', toolName: 'private', ms: ++seq } }, seq, conversationId, null, 'chat'));
  }
  log.append(journalEvent({ type: 'hook_fired', visibility: 'private', conversationId: 'current',
    payload: { turnId: 'current', hook: 'Breaker', outcome: 'pause' } }, ++seq, 'current', null, 'chat'));
  approveHooks(runtime, store, [], {hooks: {Stop: [{hooks: [{type:'builtin', name:'verify-gate'}]}]}});
  await runHooks(store, 'Stop', {conversationId:'elsewhere', project:other, turnId:'elsewhere'}, false);
  const user = await api('hooks', {});
  assert.ok(user && typeof user === 'object' && 'recentRuns' in user);
  assert.deepEqual(user.recentRuns, []);
  const scope = { project, conversationId: 'current' };
  const local = await api('hooks/inspect', scope);
  assert.ok(local && typeof local === 'object' && 'recentRuns' in local);
  assert.deepEqual(local.recentRuns, [{ event: 'ToolLoop', decision: 'pause', ms: 1 }]);
  assert.doesNotMatch(JSON.stringify(local), /private|elsewhere|neighbour|Breaker/);
  assert.match(JSON.stringify(local), /answered/);
  assert.ok('verifyNotice' in local && local.verifyNotice === true);
  for (const conversationId of ['missing', 'archived', 'remote', 'elsewhere']) {
    await assert.rejects(api('hooks/inspect', { project, conversationId }), /会话/);
  }
  await assert.rejects(api('hooks/inspect', { conversationId: 'current' }), /会话/);
  // A long event from another session pushes the older receipt outside the bounded tail.
  const event = journalEvent({type:'hook_fired',conversationId:'current',
    payload:{turnId:'current',hook:'SubagentStop',outcome:'retry'}}, ++seq, 'neighbour', null, 'chat');
  log.append({...event,payload:{padding:'x'.repeat(300000)}});
  log.append({...event,seq:++seq,session_id:'current'});
  appendFileSync(join(runtime,'chat-events.jsonl'), JSON.stringify({...event,seq:++seq,session_id:'current'}));
  const tail = await api('hooks/inspect', scope);
  assert.ok(tail && typeof tail === 'object' && 'recentRuns' in tail);
  assert.deepEqual(tail.recentRuns,[{event:'SubagentStop',decision:'retry'}]);
  denied = [project];
  await assert.rejects(api('hooks/inspect', scope), /受保护/);
});
