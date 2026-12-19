import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { Socket } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { commitMemoryFiles, readMemoryFiles, type MemoryEntry } from '../../src/chat/memory-files.ts';
import { searchMemory } from '../../src/chat/memory-index.ts';
import { closeMemoryIndexMonitor } from '../../src/chat/memory-index-watch.ts';
import { createMemoryRetrieval } from '../../src/chat/memory-retrieval.ts';
import { tmpRoot } from '../helpers/platform.ts';

test('offline lexical retrieval, scope boundary and optional adapter failure', async t => {
  const runtime = mkdtempSync(join(tmpRoot, 'lexical-fixture-'));
  t.after(async () => { await closeMemoryIndexMonitor(runtime); rmSync(runtime, { recursive: true, force: true }); });
  let network = 0;
  const blocked = (): never => { network++; throw Error('offline'); };
  t.mock.method(globalThis, 'fetch', blocked);
  t.mock.method(Socket.prototype, 'connect', blocked);
  const a = 'project:alpha', b = 'project:beta';
  const cases = [
    ['TKT104', 'Nimbus', 'restore database', 'recover datastore', 'penguin'],
    ['TKT280', 'Quartz', 'replace battery', 'swap cell', 'dolphin'],
    ['TKT917', 'Topaz', 'rotate credential', 'renew password', 'ostrich'],
  ] as const;
  const rows: MemoryEntry[] = [];
  for (const [ticket, name, action] of cases) {
    for (const scope of [a, b]) rows.push({ id: ticket, text: `${ticket} ${name} ${action}`, scope,
      type: 'fact', status: 'active', agent_id: 'fixture', mode: 'code', source_kind: 'stated',
      source_events: [], supersedes: [], created: '2026-01-01', updated: '2026-01-01' });
  }
  rows.push({ ...rows[0]!, id: 'retired', status: 'archived' });
  await commitMemoryFiles(runtime, { expectedRevision: readMemoryFiles(runtime).revision, upserts: rows });
  const counts = { ticket: 0, scoped: 0, paraphrase: 0, empty: 0 };
  const search = (query: string) => searchMemory(runtime, [a], query).map(hit => [hit.scope, hit.id]);
  for (const [ticket, name, , paraphrase, absent] of cases) {
    const expected = [[a, ticket]];
    assert.deepEqual(search(ticket), expected); counts.ticket++;
    assert.deepEqual(search(name), expected); counts.scoped++;
    const hits = search(paraphrase);
    counts.paraphrase += Number(hits.some(([scope, id]) => scope === a && id === ticket));
    assert.deepEqual(hits, []);
    assert.deepEqual(search(absent), []); counts.empty++;
  }
  assert.deepEqual(counts, { ticket: 3, scoped: 3, paraphrase: 0, empty: 3 });
  let fail = false, attempts = 0;
  const retrieval = createMemoryRetrieval({ rank(_query, candidates) {
    attempts++;
    if (fail) throw Error('synthetic model/vector backend unavailable');
    assert.deepEqual(candidates.map(c => [c.scope, c.id]).sort(), cases.map(([ticket]) => [a, ticket]).sort());
    const index = candidates.findIndex(c => c.readText().includes('Topaz'));
    return [-1, index, index, 9999];
  } });
  const query = () => searchMemory(runtime, [a], 'TKT104', 8, { retrieval }).map(hit => hit.id);
  assert.deepEqual(query(), ['TKT917']);
  assert.deepEqual(retrieval.status(), { mode: 'local-adapter', degraded: false });
  fail = true;
  assert.deepEqual(query(), ['TKT104']);
  assert.deepEqual(retrieval.status(), { mode: 'sqlite-fts', degraded: true });
  assert.deepEqual(query(), ['TKT104']);
  assert.equal(attempts, 2);
  assert.equal(network, 0);
  t.diagnostic(`exact ${counts.ticket}/3, scoped ${counts.scoped}/3, paraphrase recall ${counts.paraphrase}/3, no-answer ${counts.empty}/3, outbound attempts ${network}`);
});
