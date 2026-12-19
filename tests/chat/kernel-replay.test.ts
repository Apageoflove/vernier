import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEventBus } from '../../src/chat/events.ts';

function fixture() {
  const runtime = mkdtempSync(join(tmpdir(), 'kernel-replay-'));
  return { runtime, bus: createEventBus({runtime, capacity: 1}) };
}
test('S01 compaction estimates survive restart and retain causal order', () => {
  const {runtime, bus} = fixture();
  bus.emit({type:'compaction_start', conversationId:'a', payload:{beforeTokens:100,afterTokens:null}});
  bus.emit({type:'compaction_end', conversationId:'a', payload:{beforeTokens:100,afterTokens:30}});
  const rows = createEventBus({runtime}).replay('a');
  assert.equal(rows[1].parent_id,rows[0].event_id);
  assert.equal(rows[1].payload.afterTokens,30);
});
test('S09 preserves both effective window settings for the same session', () => {
  const {bus} = fixture();
  for (const effectiveWindow of [200000,1000000]) bus.emit({type:'context_window_changed',conversationId:'a',payload:{rawWindow:1000000,effectiveWindow,threshold:effectiveWindow*0.8}});
  assert.deepEqual(bus.replay('a').map(e=>e.payload.threshold),[160000,800000]);
});
test('S10 projection excludes private injections, other sessions and arbitrary raw content', () => {
  const {bus,runtime} = fixture();
  const payload = {source:'memory',tokens:5,content:'SECRET_SENTINEL'};
  for (const [conversationId,visibility] of [['a','session'],['b','session'],['a','private']] as const) bus.emit({type:'injection',conversationId,visibility,payload});
  assert.deepEqual(bus.replay('a').map(e=>e.payload),[{source:'memory',tokens:5}]);
  assert.ok(!readFileSync(join(runtime,'chat-events.jsonl'),'utf8').includes('SECRET_SENTINEL'));
});
test('S13 resumes after the last committed event despite a torn tail', () => {
  const {bus,runtime} = fixture();
  bus.emit({type:'notification',conversationId:'a',level:'info',title:'old',body:''});
  appendFileSync(join(runtime,'chat-events.jsonl'),'{"incomplete":');
  const next = createEventBus({runtime});
  next.emit({type:'notification',conversationId:'a',level:'success',title:'done',body:''});
  assert.deepEqual(next.replay('a').map(e=>e.seq),[1,2]);
  assert.equal(next.replay('a')[1].payload.level,'success');
});

test('lifecycle metadata survives disk replay without exposing undeclared fields', () => {
  const { runtime, bus } = fixture();
  const conversationId = 'projection';
  const window = { rawWindow: 128000, effectiveWindow: 64000, threshold: 48000, windowKnown: false, enabled: false };
  const registry = { source: 'session', tools: ['read'], added: ['read'], removed: ['write'] };
  const injection = { source: 'rules', entry: 'AGENTS.md', bytes: 20, tokens: 5 };
  const hook = { hook: 'PreCompact', outcome: 'block', ms: 0, stdoutBytes: 0, exitCode: 2, turnId: 'turn-1' };
  const end = { beforeTokens: 100, afterTokens: null, reason: 'manual', status: 'cancelled', turnId: 'turn-1' } as const;
  const withBody = { ...injection, content: 'PRIVATE-RULE-BODY' };
  bus.emit({ type: 'context_window_changed', conversationId, payload: window });
  bus.emit({ type: 'tool_registry_changed', conversationId, payload: registry });
  bus.emit({ type: 'injection', conversationId, payload: withBody });
  bus.emit({ type: 'hook_fired', conversationId, payload: hook });
  bus.emit({ type: 'compaction_end', conversationId, payload: end });
  const restored = createEventBus({ runtime }).replay(conversationId);
  assert.deepEqual(restored.map(row => row.payload), [window, registry, injection, hook, end]);
  assert.doesNotMatch(readFileSync(join(runtime, 'chat-events.jsonl'), 'utf8'), /PRIVATE-RULE-BODY/);
});

test('changed file paths stay out of durable block identifiers', () => {
  const { runtime, bus } = fixture();
  const path = 'private-customer/project/notes.md';
  for (const via of [undefined, 'shell'] as const) {
    bus.emit({ type: 'block', conversationId: 'a', turnId: 't', block: {
      kind: 'change', id: `change:${path}`, change: { path, line: 1, before: '', after: 'edit', truncated: false }, via,
    } });
  }
  const [first, second] = createEventBus({ runtime }).replay('a');
  assert.ok(first.payload.blockId);
  assert.equal(first.payload.blockId, second.payload.blockId);
  assert.equal(readFileSync(join(runtime, 'chat-events.jsonl'), 'utf8').includes(path), false);
});
