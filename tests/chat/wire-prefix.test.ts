/** Verify that attribution measures serialized protocol fields and distinguishes an append from a changed prefix. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as cache from '../../src/chat/prompt-cache.ts';

test('appending a message preserves the previous outbound prefix on all three transports', () => {
  const row = { role: 'user', content: 'secret-fixture' };
  for (const api of ['openai-completions', 'openai-responses', 'anthropic-messages'] as const) {
    const body = (messages: unknown[]) => api === 'openai-completions'
      ? { tools: [], messages: [{ role: 'system', content: 'rules' }, ...messages] }
      : api === 'openai-responses' ? { tools: [], instructions: 'rules', input: messages } : { tools: [], system: [{ type: 'text', text: 'rules' }], messages };
    const first = cache.observeWirePrefix(api, 'route', body([row]));
    assert.equal(first?.cause, 'first_request');
    const second = cache.observeWirePrefix(api, 'route', body([row, { role: 'assistant', content: 'ok' }]), first);
    assert.equal(second?.cause, null);
    assert.equal(second?.messageCount, 2);
    assert.ok(!JSON.stringify(second).includes('secret-fixture'));
    assert.equal(cache.observeWirePrefix(api, 'route', body([{ ...row, content: 'changed' }]), second)?.cause, 'prefix_messages_changed');
  }
});

test('wire measurement records changed tool bytes even when the JSON object is structurally equivalent', () => {
  const body = { tools: [{ name: 'read', description: '读' }], messages: [{ role: 'system', content: 'rules' }] };
  const first = cache.observeWirePrefix('openai-completions', 'fixture', body);
  const next = cache.observeWirePrefix('openai-completions', 'fixture', { ...body, tools: [{ description: '读', name: 'read' }] }, first);
  assert.equal(next?.cause, 'tools_changed');
  assert.equal(first?.toolBytes, Buffer.byteLength(JSON.stringify(body.tools)));
  assert.equal(cache.observeWirePrefix('openai-completions', 'fixture', {}, next), null);
});
