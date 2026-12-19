import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createRulesSourceSection, type ProjectRulesView } from '../../src/chat/insights/rules-source.ts';
import type { InsightsDeps } from '../../src/chat/insights/index.ts';
import { loadRuleFile } from '../../src/chat/prompts.ts';
import { openChatStore } from '../../src/chat/store.ts';
import type { Conversation } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';

const digest = (text: string) => 'sha256:' + createHash('sha256').update(text).digest('hex');

function conversation(project: string, id: string, updatedAt: string): Conversation {
  return {
    id, title: id, project, modelId: null, mode: 'chat', permission: 'auto-edit', thinking: 'off', pinned: false, archived: false,
    origin: 'user', createdAt: updatedAt, updatedAt, lastStatus: 'idle', unread: false,
  };
}

function setup(t: TestContext) {
  const runtime = mkdtempSync(join(tmpRoot, 'insights-rules-'));
  const store = openChatStore(runtime);
  t.after(() => {
    store.db.close();
    rmSync(runtime, { recursive: true, force: true });
  });
  const section = createRulesSourceSection({ runtime, store } as InsightsDeps);
  const path = join(runtime, 'AGENTS.md');
  const targets = [{ client: 'codex', path }];
  const project = (name: string) => {
    const dir = join(runtime, name);
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  const scope = (dir: string, id = 'c1') => {
    store.saveConversation(conversation(dir, id, '2026-01-01T00:00:00.000Z'));
    assert.ok(section.get);
    const view = (section.get(new URLSearchParams()) as { projectRules: ProjectRulesView[] }).projectRules;
    const found = view.find(entry => entry.project === dir);
    assert.ok(found, 'scope is listed');
    return found;
  };
  return { section, path, targets, runtime, store, project, scope };
}

test('rules source: reports the project rule file the loader selected, without rule text', (t) => {
  const { project, scope } = setup(t);
  const dir = project('harness-rules');
  mkdirSync(join(dir, '.harness'), { recursive: true });
  writeFileSync(join(dir, '.harness', 'rules.md'), '项目规则正文\n');
  const view = scope(dir);
  assert.equal(view.name, '.harness/rules.md');
  assert.deepEqual([...view.candidates], ['.harness/rules.md']);
  assert.equal(view.digest, digest('项目规则正文\n'));
  assert.equal(view.bytes, Buffer.byteLength('项目规则正文\n'));
  assert.equal(view.loadedBytes, view.bytes);
  assert.equal(view.limit, 20 * 1024);
  assert.equal(view.truncated, false);
  assert.equal(view.updatedAt, new Date(loadRuleFile(dir)!.mtimeMs).toISOString());
  const shown = JSON.stringify(view);
  assert.doesNotMatch(shown, /项目规则正文/);
});

test('rules source: ambient AGENTS.md and CLAUDE.md are never selected and never reported', (t) => {
  const { project, scope } = setup(t);
  const dir = project('ambient-only');
  writeFileSync(join(dir, 'AGENTS.md'), 'SENTINEL-AMBIENT-AGENTS\n');
  writeFileSync(join(dir, 'CLAUDE.md'), 'SENTINEL-AMBIENT-CLAUDE\n');
  const view = scope(dir);
  assert.equal(view.name, null);
  assert.equal(view.digest, null);
  assert.equal(view.bytes, null);
  assert.equal(view.loadedBytes, null);
  assert.equal(view.limit, null);
  assert.equal(view.updatedAt, null);
  assert.equal(view.truncated, false);
  assert.deepEqual([...view.candidates], ['.harness/rules.md'], 'only the Trutina-owned path is ever tried');
  assert.doesNotMatch(JSON.stringify(view), /SENTINEL-AMBIENT/);

  // With the active file present the ambient files still stay out of the view and out of the injected text.
  mkdirSync(join(dir, '.harness'), { recursive: true });
  writeFileSync(join(dir, '.harness', 'rules.md'), 'ACTIVE-RULES\n');
  const active = scope(dir);
  assert.equal(active.name, '.harness/rules.md');
  assert.equal(active.digest, digest('ACTIVE-RULES\n'));
  assert.doesNotMatch(JSON.stringify(active), /SENTINEL-AMBIENT/);
  assert.equal(loadRuleFile(dir)!.text, 'ACTIVE-RULES\n');
});

test('rules source: reports the missing-rule case instead of guessing', (t) => {
  const { project, scope } = setup(t);
  const view = scope(project('no-rules'));
  assert.equal(view.name, null);
  assert.equal(view.digest, null);
  assert.equal(view.bytes, null);
  assert.equal(view.loadedBytes, null);
  assert.equal(view.limit, null);
  assert.equal(view.updatedAt, null);
  assert.equal(view.truncated, false);
  assert.deepEqual([...view.candidates], ['.harness/rules.md']);
});

test('rules source: a file above 20KB reports what was actually loaded', (t) => {
  const { project, scope } = setup(t);
  const dir = project('oversized');
  mkdirSync(join(dir, '.harness'), { recursive: true });
  const text = 'a'.repeat(20 * 1024 + 512);
  writeFileSync(join(dir, '.harness', 'rules.md'), text);
  const loaded = loadRuleFile(dir)!;
  const view = scope(dir);
  assert.equal(view.name, '.harness/rules.md');
  assert.equal(view.truncated, true);
  assert.equal(view.bytes, Buffer.byteLength(text));
  assert.equal(view.limit, 20 * 1024);
  assert.equal(view.loadedBytes, Buffer.byteLength(loaded.text));
  assert.ok(view.loadedBytes > view.limit, 'the truncation notice is part of the loaded text');
  assert.equal(view.digest, digest(loaded.text));
  assert.notEqual(view.digest, digest(text));
  assert.match(loaded.text, /\.harness\/rules\.md/);
});

test('rules source: only scopes with a conversation are inspected, most recent first', (t) => {
  const { section, store, project, runtime } = setup(t);
  const older = project('older');
  const newer = project('newer');
  const outside = mkdtempSync(join(tmpRoot, 'insights-rules-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  mkdirSync(join(older, '.harness'), { recursive: true });
  mkdirSync(join(newer, '.harness'), { recursive: true });
  writeFileSync(join(older, '.harness', 'rules.md'), '旧\n');
  writeFileSync(join(newer, '.harness', 'rules.md'), '新\n');
  writeFileSync(join(outside, 'AGENTS.md'), '未授权\n');
  store.saveConversation(conversation(older, 'old', '2026-01-01T00:00:00.000Z'));
  store.saveConversation(conversation(newer, 'new', '2026-02-01T00:00:00.000Z'));
  assert.ok(section.get);
  const view = (section.get(new URLSearchParams()) as { projectRules: ProjectRulesView[] }).projectRules;
  assert.deepEqual(view.map(entry => entry.project), [newer, older]);
  assert.doesNotMatch(JSON.stringify(view), /未授权/);
  assert.equal('text' in view[0]!, false);
  assert.ok(runtime.length > 0);
});

test('rules scanner shows conflicting and duplicate candidates without changing either store or source', async t => {
  const { section, path } = setup(t);
  const original = '- Keep a history\n- Never publish results\n';
  writeFileSync(path, original);
  await section.post!('save', { text: 'Keep a history' });
  await section.post!('save', { text: 'Always publish results' });
  const scan = await section.post!('scan', { paths: [path] }) as {
    sources: { candidates: { duplicate: boolean; conflicts: string[] }[] }[];
  };
  assert.equal(scan.sources[0]?.candidates[0]?.duplicate, true);
  assert.deepEqual(scan.sources[0]?.candidates[1]?.conflicts, ['Always publish results']);
  assert.equal(readFileSync(path, 'utf8'), original);
  assert.equal((await section.get!(new URLSearchParams()) as { rules: unknown[] }).rules.length, 2);
});

test('rules export requires explicit confirmation, rejects stale preview, and preserves human content', async t => {
  const { section, path, targets } = setup(t);
  const original = '# User notes\r\n\r\nPreserve this.\r\n';
  writeFileSync(path, original);
  await section.post!('save', { text: 'Keep a history' });
  const plan = async () => await section.post!('preview', { targets }) as { planHash: string; files: { before: string; after: string }[] };
  const stale = await plan();
  assert.equal(stale.files[0]?.before, '');
  assert.match(stale.files[0]?.after ?? '', /Keep a history/);
  await assert.rejects(async () => section.post!('apply', { targets, planHash: stale.planHash }), /必须确认/);
  writeFileSync(path, `${original}External edit.\r\n`);
  await assert.rejects(async () => section.post!('apply', { targets, planHash: stale.planHash, confirmed: true }), /stale/);
  const fresh = await plan();
  await section.post!('apply', { targets, planHash: fresh.planHash, confirmed: true });
  const result = readFileSync(path, 'utf8');
  assert.ok(result.startsWith(`${original}External edit.\r\n`));
  assert.match(result, /local-harness managed:start[\s\S]*Keep a history[\s\S]*local-harness managed:end/);
});
