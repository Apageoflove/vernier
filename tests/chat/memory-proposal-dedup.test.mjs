import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { tmpRoot } from '../helpers/platform.ts';
import { createChatEngine } from '../../src/chat/engine.ts';
import { openChatStore, createEventBus, defaultSettings } from '../../src/chat/store.ts';
import { memoryProposalExtension } from '../../src/chat/memory-proposals.ts';
import { createMemoryPolicy } from '../../src/chat/memory-policy.ts';
import { readMemoryFiles } from '../../src/chat/memory-files.ts';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';

function fixture(t) {
  mkdirSync(tmpRoot, { recursive: true });
  const root = mkdtempSync(join(tmpRoot, 'proposal-dedup-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }));
  return root;
}

test('real memory_propose turns before and after approval retain one ID and all sources', async t => {
  const root = fixture(t), runtime = join(root, 'runtime'), project = join(root, 'project');
  mkdirSync(project);
  const host = { agentId: 'coding', projectId: project, mode: 'coding', sharedScopes: ['user'], canApprove: true };
  const store = openChatStore(runtime), bus = createEventBus({ runtime });
  const settings = defaultSettings();
  const faux = fauxProvider({ provider: 'dedup', api: 'faux', models: [{ id: 'm' }] });
  const model = { id: 'dedup/m', providerId: 'dedup', label: 'Fixture', source: 'custom', contextWindow: 128000, maxOutputTokens: 4096, toolCall: true };
  const models = { list: () => [model], get: () => model, pick: () => model,
    register: async registry => { registry.registerNativeProvider(faux.provider); return registry.getModel('dedup', 'm'); } };
  const engine = createChatEngine({ runtime, store, bus, models, settings: () => settings, extensions: [memoryProposalExtension(() => settings)] });
  const ids = [], turns = [];
  try {
    const viewer = engine.createConversation({ project, modelId: model.id });
    for (const text of ['Keep caf\u00e9 receipts', 'Keep cafe\u0301   receipts', 'Keep caf\u00e9 receipts']) {
      if (turns.length === 2) {
        const policy = createMemoryPolicy(runtime);
        const [pending] = await policy.proposals(host);
        const approved = await policy.decide(host, pending.id, 'approve', pending.scope);
        assert.deepEqual([...approved.source_events].sort(), [...turns].sort());
      }
      const args = { audience: 'local', type: 'preference', text };
      faux.setResponses([fauxAssistantMessage(fauxToolCall('memory_propose', args), { stopReason: 'toolUse' }), ctx => {
        const reply = ctx.messages.findLast(m => m.role === 'toolResult');
        assert.equal(reply.isError, false); ids.push(JSON.parse(reply.content[0].text).id);
        return fauxAssistantMessage('ok');
      }]);
      const { turn } = await engine.runToCompletion(viewer.id, { text, access: 'edit', modelId: model.id });
      assert.equal(turn.status, 'done'); turns.push(turn.id);
    }
  } finally { await engine.close(); store.db.close(); }
  assert.equal(new Set(ids).size, 1);
  assert.equal(new Set(turns).size, 3);
  const policy = createMemoryPolicy(runtime);
  assert.deepEqual(await policy.proposals(host), []);
  const { entries } = readMemoryFiles(runtime);
  assert.equal(entries.length, 1);
  const [active] = entries;
  assert.equal(active.status, 'active');
  assert.deepEqual([...active.source_events].sort(), turns.sort());
  const revision = readMemoryFiles(runtime).revision;
  await createMemoryPolicy(runtime).decide(host, active.id, 'approve', active.scope);
  assert.equal(readMemoryFiles(runtime).revision, revision);
});

test('CAS merges pending evidence, preserves historical IDs and isolates explicit request keys', async t => {
  const runtime = fixture(t), policy = createMemoryPolicy(runtime);
  const host = { projectId: 'a', agentId: 'writer', mode: 'coding', sharedScopes: ['user'], canApprove: true };
  const draft = { scope: 'project:a', type: 'preference', source_kind: 'stated', text: 'Weekly review', source_events: ['b', 'a'] };
  const submit = (patch, writer = host, options = {}) => createMemoryPolicy(runtime).submit(writer, { ...draft, ...patch }, { requireReview: true, ...options });
  const explicit = await submit({}, host, { idempotencyKey: 'fixed' });
  const original = await submit({});
  assert.notEqual(original.id, explicit.id);
  const patches = ['e', 'c', 'd'].map(e => ({ source_events: [e] }));
  const results = await Promise.all(patches.map(patch => submit(patch)));
  assert.ok(results.every(row => row.id === original.id));
  assert.deepEqual((await submit({})).source_events.slice().sort(), ['a', 'b', 'c', 'd', 'e']);
  await assert.rejects(submit(patches[0], host, { idempotencyKey: 'fixed' }), { code: 'conflict' });
  assert.deepEqual(await submit({}, host, { idempotencyKey: 'fixed' }), explicit);
  const otherScope = await submit({ scope: 'shared:user' });
  const otherAuthor = await submit({}, { ...host, agentId: 'other' });
  const otherSource = await submit({ source_kind: 'observed' });
  const target = await policy.decide(host, otherSource.id, 'approve', draft.scope);
  const replacement = await submit({ supersedes: [target.id] });
  assert.equal(new Set([original, otherScope, otherAuthor, otherSource, replacement].map(row => row.id)).size, 5);
  await policy.decide(host, replacement.id, 'approve', draft.scope);
  const corroborate = event => submit({ supersedes: [target.id], source_events: [event] });
  const later = ['after-approval-1', 'after-approval-2', 'after-approval-1'];
  const concurrent = await Promise.all(later.map(corroborate));
  for (const row of concurrent) {
    assert.equal(row.id, replacement.id);
    assert.equal(row.status, 'active');
  }
  const reopened = await corroborate(later[0]);
  assert.deepEqual([...reopened.source_events].sort(), ['a', 'after-approval-1', 'after-approval-2', 'b']);
  const mergedRevision = readMemoryFiles(runtime).revision;
  await Promise.all(later.map(corroborate));
  assert.equal(readMemoryFiles(runtime).revision, mergedRevision);
  await policy.decide(host, original.id, 'reject', draft.scope);
  const revision = readMemoryFiles(runtime).revision;
  assert.equal((await submit({ source_kind: 'observed' })).status, 'superseded');
  for (const patch of patches) assert.equal((await submit(patch)).status, 'archived');
  assert.equal(readMemoryFiles(runtime).revision, revision);
});
