import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { tmpRoot } from '../helpers/platform.ts';
import { openKnowledge } from '../../src/chat/knowledge.ts';

/** Explicitly enabled for the prepared native/runtime release smoke. No download occurs here. */
test('pinned multilingual CPU model improves paraphrases and preserves no-answer and exact queries', {
  skip: process.env.HARNESS_KNOWLEDGE_MODEL_SMOKE !== '1' && 'set HARNESS_KNOWLEDGE_MODEL_SMOKE=1 with the prepared E5 runtime',
}, async t => {
  const path = mkdtempSync(join(tmpRoot, 'knowledge-e5-'));
  const service = openKnowledge(path);
  const admin = { ownerId: 'local', management: true };
  const reader = { ownerId: 'local' };
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => { requests++; throw new Error('network prohibited in offline knowledge smoke'); };
  t.after(async () => {
    globalThis.fetch = originalFetch;
    await service.close();
    rmSync(path, { recursive: true, force: true });
  });
  const doc = (filename: string, markdown: string) => service.importDocument(admin, { filename, markdown }).document;
  const english = doc('people.md', '# Paid time off\nAll salaried workers receive ten paid vacation days each year.');
  const recovery = doc('security.md', '# Recovery credentials\nRotate emergency secret keys after the outage.');
  const chinese = doc('release.md', '# 发布操作\n远程服务到期后无需重新启动，只需要重载配置。');
  const exact = doc('client.md', '# 客户端\n只在 v1.2 使用 `Cloud::open_session`。');
  doc('appearance.md', '# UI colors\nSet the background theme to green.');
  const queries = [
    ['怎么更新线上参数又不停机', chinese.id],
    ['annual leave entitlement', english.id],
    ['how can I replace the keys used after an incident', recovery.id],
  ] as const;
  const start = performance.now();
  assert.equal(service.status().vector, 'pending');
  const indexed = await service.index(reader, 24);
  assert.equal(indexed.indexed, 5, JSON.stringify(indexed.status));
  t.diagnostic(`cold init + 5 passages: ${Math.round(performance.now() - start)} ms`);
  let misses = 0;
  for (const [query, wanted] of queries) {
    const lexical = await service.search(reader, query, { keywordOnly: true });
    if (lexical.hits[0]?.documentId !== wanted) misses++;
    const startQuery = performance.now();
    const hybrid = await service.search(reader, query);
    t.diagnostic(`${query}: ${Math.round(performance.now() - startQuery)} ms`);
    assert.equal(hybrid.status.mode, 'hybrid');
    assert.equal(hybrid.hits[0]?.documentId, wanted, JSON.stringify(hybrid.hits));
  }
  assert.ok(misses >= 2);
  for (const query of ['the wingspan of an albatross', 'salt content of Neptune', '地球到北极星有多远']) {
    assert.deepEqual((await service.search(reader, query)).hits, [], query);
  }
  for (const query of ['Cloud::open_session', 'v1.2', '客户端']) {
    assert.equal((await service.search(reader, query, { keywordOnly: true })).hits[0]?.documentId, exact.id);
    assert.equal((await service.search(reader, query)).hits[0]?.documentId, exact.id);
  }
  const updateStart = performance.now();
  service.update(admin, exact.id, { markdown: '# 客户端\n只在 v1.3 使用 `Cloud::open_session`。' });
  assert.equal((await service.index(reader)).indexed, 1);
  t.diagnostic(`single edited passage + reindex: ${Math.round(performance.now() - updateStart)} ms`);
  assert.equal(requests, 0);
});
