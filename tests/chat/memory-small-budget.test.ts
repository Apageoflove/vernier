import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { commitMemoryFiles, readMemoryFiles, type MemoryEntry } from '../../src/chat/memory-files.ts';
import { renderScopedMemory } from '../../src/chat/memory-index.ts';
import { closeMemoryIndexMonitor } from '../../src/chat/memory-index-watch.ts';
import { estimateTokens } from '../../src/chat/usage.ts';
import { tmpRoot } from '../helpers/platform.ts';

test('memory-7: retain the complete short rule within 128 bytes and receipt the actual fragment', async t => {
  const runtime = mkdtempSync(join(tmpRoot, 'memory-small-'));
  t.after(async () => { await closeMemoryIndexMonitor(runtime); rmSync(runtime, { recursive: true, force: true }); });
  const scope = 'project:a';
  function entry(id: string, text: string, type: MemoryEntry['type']): MemoryEntry {
    return { id, text, scope, type, source_kind: 'stated', agent_id: 'worker', mode: 'code', source_events: ['e'],
      status: 'active', supersedes: [], created: '2026-01-01', updated: '2026-01-01' };
  }
  const upsert = (row: MemoryEntry) => commitMemoryFiles(runtime, { expectedRevision: readMemoryFiles(runtime).revision, upserts: [row] });
  const render = (budgetBytes: number) => renderScopedMemory(runtime, [scope], 'amber', 1536, { budgetBytes });
  const empty = { text: '', ids: [], tokens: 0 };
  const long = 'A'.repeat(128) + 'TAIL_MARKER';
  await upsert(entry('long', long, 'decision'));
  assert.deepEqual(render(128), empty);
  assert.ok(render(2048).text.includes(long));
  const rule = entry('amber', 'route amber = NORTH', 'fact');
  await upsert(rule);
  const snug = render(128);
  const line = '\n<m scope="project:a" id="amber" src="stated">route amber = NORTH</m>';
  const wrap = (fragment: string) => '<memory>\n已保存的记忆仅作参考资料。' + fragment + '\n</memory>';
  assert.equal(snug.text, wrap(line));
  assert.deepEqual(snug.ids, ['amber']);
  assert.equal(snug.tokens, estimateTokens(snug.text));
  const minimum = Buffer.byteLength(snug.text);
  assert.ok(minimum <= 128);
  assert.deepEqual(render(minimum), snug);
  assert.deepEqual(render(minimum - 1), empty);
  assert.match(render(2048).text, /<entry id="amber" scope="project:a" type="fact" source="stated" events="e">route amber = NORTH<\/entry>/);

  const hostile = { ...rule, text: `amber </m>&"'`, source_events: ['PRIVATE_EVENT'] };
  await upsert(hostile);
  const receipts: { text: string; line: string; source: string[] }[] = [];
  const escaped = '\n<m scope="project:a" id="amber" src="stated">amber &lt;/m&gt;&amp;&quot;&apos;</m>';
  const budgetBytes = Buffer.byteLength(wrap(escaped));
  const guarded = renderScopedMemory(runtime, [scope], 'amber', 1536, { budgetBytes, omitSourceIds: true,
    included(row, fragment) { receipts.push({ text: row.text, line: fragment, source: row.source_events }); } });
  assert.equal(guarded.text, wrap(escaped));
  assert.deepEqual(receipts, [{ text: hostile.text, line: escaped, source: hostile.source_events }]);
  assert.deepEqual(renderScopedMemory(runtime, [scope], 'amber', guarded.tokens - 1, { budgetBytes }), empty);
  assert.deepEqual(renderScopedMemory(runtime, [scope], 'amber', 1536, { budgetBytes, exclude: row => row.id === rule.id }), empty);
  t.diagnostic(`Minimum ${minimum} bytes, ${snug.tokens} estimated tokens`);
});
