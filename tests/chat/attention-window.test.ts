// Exercise Pi observation masking and re-reading against offline transcript and Turn fixtures.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { historyIsLegal, type TranscriptMessage } from '../../src/chat/steer-preempt.ts';
import { applyAttentionWindow, readMaskedObservation } from '../../src/chat/attention-window.ts';
import type { Turn } from '../../src/chat/types.ts';

const conversationId = 'conversation-a';
const options = { conversationId, recentToolResults: 1 };
const large = '工具🙂'.repeat(3000);

/** Create a paired Pi tool call/result, preserving extra fields the masker must not rewrite. */
function pair(id: string, text: string) {
  return [
    { role: 'assistant', content: [{ type: 'toolCall', id, name: 'read', arguments: { path: 'note' } }] },
    { role: 'toolResult', toolCallId: id, toolName: 'read', isError: false, timestamp: 123,
      details: { source: 'note' }, content: [{ type: 'text', text }] },
  ] as const;
}

/** Reproduce the host's tool block id and result representation without writing a store. */
function turn(text: string): Pick<Turn, 'conversationId' | 'blocks' | 'undone'> {
  return { conversationId, undone:false, blocks: [{ kind: 'tool', id: 'tool:first', name: 'read', args: {}, status: 'done',
    result: text, startedAt: '', endedAt: '' }] };
}

test('only long old text parts change, with protocol, images, error status and the newest result intact', () => {
  const [call, result] = pair('first', large);
  const image = { type: 'image', data: 'AA==', mimeType: 'image/png' };
  const old = { ...result, isError: true, content: [image, ...result.content, { type: 'text', text: '错误原因' }] };
  const input = [{ role: 'system', content: large }, { role: 'user', content: large },
    { role: 'compactionSummary', summary: large }, call, old, ...pair('recent', large),
    { role: 'assistant', content: [{ type: 'text', text: large }] }];
  const before = structuredClone(input);
  const masked = applyAttentionWindow(input, options);
  assert.deepEqual(input, before);
  assert.ok(historyIsLegal(masked.messages));
  assert.equal(masked.messages.length, input.length);
  for (const [i, msg] of input.entries()) if (msg !== old) assert.equal(masked.messages[i], msg);
  const replacement = masked.messages[4] as typeof old;
  const digest = createHash('sha256').update(large).digest('hex');
  const marker = (replacement.content[1] as { text: string }).text;
  assert.match(marker, new RegExp('sha256:' + digest));
  assert.ok(!marker.includes(large) && !marker.includes(conversationId));
  assert.deepEqual(replacement, { ...old, content: [image, { type: 'text', text: marker }, old.content[2]] });
  // Two CJK characters and one emoji use 3 + 3 + 4 UTF-8 bytes, repeated 3000 times.
  assert.deepEqual(masked.pointers, [{ conversationId, toolCallId: 'first', partIndex: 1, bytes: 30000, sha256: digest }]);
  assert.equal(readMaskedObservation(masked.pointers[0]!, { conversationId, messages: input }), large);
  assert.deepEqual(applyAttentionWindow(masked.messages, options).messages, masked.messages);
});

test('a scoped pointer rejects a different session, a changed part or a truncated workbench copy', () => {
  const text = '原文'.repeat(1000);
  const messages = [...pair('first', text), ...pair('last', 'ok')];
  const { pointers: [pointer] } = applyAttentionWindow(messages, options);
  assert.ok(pointer);
  assert.equal(readMaskedObservation(pointer, { conversationId, turns: [turn(text)] }), text);
  assert.equal(readMaskedObservation(pointer, { conversationId, turns: [turn(text.slice(0, 30))] }), null);
  assert.equal(readMaskedObservation(pointer, { conversationId, turns: [{ ...turn(text), hidden: true }] }), null);
  assert.equal(readMaskedObservation(pointer, { conversationId, turns: [{ ...turn(text), undone: true }] }), null);
  assert.equal(readMaskedObservation(pointer, { conversationId, turns: [{ ...turn(text), withdrawnAt: 'now' }] }), null);
  assert.equal(readMaskedObservation(pointer, { conversationId, turns: [{ ...turn(text), conversationId: 'other' }] }), null);
  assert.equal(readMaskedObservation(pointer, { conversationId: 'other', messages }), null);
  assert.equal(readMaskedObservation(pointer, { conversationId, messages: pair('first', '替代'.repeat(1000)) }), null);
  assert.equal(readMaskedObservation({ ...pointer, toolCallId: 'last' }, { conversationId, messages }), null);
  assert.equal(readMaskedObservation({ ...pointer, partIndex: 1 }, { conversationId, messages }), null);
  assert.equal(readMaskedObservation({ ...pointer, sha256: '0'.repeat(64) }, { conversationId, messages }), null);
});

test('the old section spends UTF-8 bytes from the front, without touching short text or the protected tail', () => {
  const text = '查'.repeat(200);
  const input = [...pair('a', text), ...pair('b', text), ...pair('c', 'ok'), ...pair('d', large)];
  const policy = { ...options, oldToolBytes: 900 };
  const result = applyAttentionWindow(input, policy);
  assert.deepEqual(result.pointers.map(p => p.toolCallId), ['b']);
  assert.equal(result.sections.oldTools.before, 1202);
  assert.ok(result.sections.oldTools.after <= 900);
  assert.equal(result.sections.recentTools.before, 30000);
  assert.equal(result.sections.recentTools.after, 30000);
  assert.equal(result.overBudgetBytes, 0);
  const tight = applyAttentionWindow(input, { ...policy, oldToolBytes: 0 });
  assert.deepEqual(tight.pointers.map(p => p.toolCallId), ['a', 'b']);
  assert.equal(tight.overBudgetBytes, tight.sections.oldTools.after);
  assert.ok(tight.overBudgetBytes > 2);
  const appended = applyAttentionWindow([...input, ...pair('e', text)], policy);
  assert.deepEqual(appended.messages.slice(0, 6), result.messages.slice(0, 6));
});

test('empty history and malformed results stay readable and produce no unusable pointer', () => {
  const input: TranscriptMessage[] = [
    { role: 'toolResult', content: [{ type: 'text', text: large }] },
    { role: 'toolResult', toolCallId: 'x', content: [null, { type: 'text', text: 1 }] },
    { role: 'toolResult', toolCallId: 'y', content: large },
  ];
  assert.deepEqual(applyAttentionWindow([], options).messages, []);
  const result = applyAttentionWindow(input, { conversationId, recentToolResults: 0 });
  assert.deepEqual(result.messages, input);
  assert.deepEqual(result.pointers, []);
  assert.throws(() => applyAttentionWindow(input, { conversationId: '' }), /conversationId/);
  assert.throws(() => applyAttentionWindow(input, { conversationId, recentToolResults: -1 }), /recentToolResults/);
});

test('custom Pi summaries count as preserved text and a non-string call id cannot become a pointer', () => {
  const input = [
    { role: 'compactionSummary', summary: '摘要' },
    { role: 'toolResult', toolCallId: 12, content: [{ type: 'text', text: large }] },
  ] as unknown as TranscriptMessage[];
  const result = applyAttentionWindow(input, { conversationId, recentToolResults: 0 });
  assert.equal(result.sections.preserved.before, 6);
  assert.equal(result.sections.preserved.after, 6);
  assert.deepEqual(result.messages, input);
  assert.deepEqual(result.pointers, []);
});

test('a byte-exact per-part limit keeps the boundary and folds the first oversized observation', () => {
  const input = [...pair('fits', 'a'.repeat(1024)), ...pair('too-big', 'a'.repeat(1025))];
  const result = applyAttentionWindow(input, { conversationId, maxTextBytes: 1024, recentToolResults: 0 });
  assert.deepEqual(result.pointers.map(p => p.toolCallId), ['too-big']);
});

// Cross the protected window, an exhausted section, a large single-user run and many interleaved turns.
for (const [count, recent, unit, repetitions] of [
  [6, 6, 'x', 8192], [7, 6, '数', 2500], [128, 4, '🙂', 4096], [1024, 8, '数据', 2048],
] as const) {
  test('long Pi history preserves the protected tail and stable prefix for ' + count + ' results', () => {
    const input: TranscriptMessage[] = [{ role: 'user', content: 'original' }];
    for (let i = 0; i < count; i++) {
      if (count === 1024 && i % 10 === 0) input.push({ role: 'user', content: 'steer ' + i });
      input.push(...pair(String(i), i + unit.repeat(repetitions)));
    }
    const policy = { conversationId, recentToolResults: recent };
    const result = applyAttentionWindow(input, policy);
    assert.equal(result.pointers.length, count - recent);
    assert.ok(historyIsLegal(result.messages));
    assert.deepEqual(applyAttentionWindow(input, policy), result);
    const start = input.findIndex(m => m.toolCallId === String(count - recent));
    assert.deepEqual(result.messages.slice(start), input.slice(start));
    const next = applyAttentionWindow([...input, ...pair('appended', large)], policy);
    assert.deepEqual(next.messages.slice(0, start), result.messages.slice(0, start));
    if (count > recent) {
      assert.ok(result.sections.oldTools.after < result.sections.oldTools.before / 40);
      const pointer = result.pointers.at(-1)!;
      assert.equal(readMaskedObservation(pointer, { conversationId, messages: input }),
        String(count - recent - 1) + unit.repeat(repetitions));
    }
  });
}
