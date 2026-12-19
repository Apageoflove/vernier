/** Check which host tool calls appear as public progress items. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PublicStream, type ProgressItem } from '../../src/pi/progress.ts';

test('list_dir and grep tool calls appear as progress items', () => {
  const items = new Map<string, ProgressItem>();
  const stream = new PublicStream((item) => items.set(item.id, item));
  stream.session({ type: 'tool_execution_start', toolName: 'list_dir', toolCallId: 'a', args: { path: 'src' } });
  stream.session({ type: 'tool_execution_end', toolName: 'list_dir', toolCallId: 'a', args: { path: 'src' } });
  stream.session({ type: 'tool_execution_start', toolName: 'grep', toolCallId: 'b', args: { pattern: 'needle', path: 'lib' } });
  stream.session({ type: 'tool_execution_end', toolName: 'grep', toolCallId: 'b', isError: true });
  stream.session({ type: 'tool_execution_start', toolName: 'unknown_tool', toolCallId: 'c' });
  const list = items.get('0:tool-a');
  const grep = items.get('0:tool-b');
  assert.equal(items.size, 2);
  assert.equal(list?.status, 'done');
  assert.match(list?.text ?? '', /src/);
  assert.equal(grep?.status, 'error');
  assert.match(grep?.text ?? '', /needle/);
});
