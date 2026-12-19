/** Read-only import scanner: per-tool file discovery, candidate parsing, problems, overflow reporting, sources untouched. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { readMemory } from '../../src/chat/memory.ts';
import { applyImport, explicitImportRoots, listImportFiles, parseCandidates, scanImportSources, type ImportRoots } from '../../src/chat/memory-import.ts';
import { tmpRoot } from '../helpers/platform.ts';

mkdirSync(tmpRoot, { recursive: true });
const temp = mkdtempSync(join(tmpRoot, 'harness-mem-import-'));
after(() => rmSync(temp, { recursive: true, force: true }));

function put(path: string, text: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, 'utf8');
  return path;
}
const digest = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

function fixtures(): { roots: ImportRoots; files: string[] } {
  const codex = join(temp, 'codex'), claude = join(temp, 'claude'), factory = join(temp, 'factory'), maus = join(temp, 'maus');
  const files = [
    put(join(codex, 'memories', 'MEMORY.md'), [
      '# Task Group: demo', 'scope: something', '', '## User preferences', '', '- 回复默认用中文，先给结论。', '- 测试只用 deepseek 或 MiniMax，', '  不用 Claude 系列。', '',
      '## Reusable knowledge', '', '- 项目用 pnpm 管理依赖。', '- 部署密钥是 sk-abcdefghijklmnopqrstuvwxyz012345', '', '### keywords', '', '- 执衡, Harness', '',
      '## Notes', '', '```', 'code block line', '```', '', '一段普通的说明文字，', '跨两行。',
    ].join('\n')),
    put(join(codex, 'AGENTS.md'), '# Rules\n\n- Keep all outputs on E:.\n'),
    put(join(claude, 'CLAUDE.md'), '## Preferences\n\n1. 用简体中文回复\n'),
    put(join(claude, 'projects', 'p1', 'memory', 'user_profile.md'), '用户是一名后端工程师。\n'),
    put(join(factory, 'memories.md'), '- 提交前先跑 lint\n'),
    put(join(maus, 'workspaces', 'bot-1', 'MEMORY.md'), '喜欢简短回答\n§\n住在上海\n'),
    put(join(maus, 'workspaces', 'bot-1', 'memory', 'log', '2026-11-27.md'), '- 今天整理了桌面\n'),
    put(join(maus, 'bots.json'), JSON.stringify([{ id: 'bot-1', name: '小助手' }])),
  ];
  return { roots: { codexHome: codex, claudeHome: claude, factoryHomes: [factory], mausData: maus }, files };
}

test('parseCandidates keeps list items and paragraphs verbatim, skips headings, code, metadata and keyword sections', () => {
  const c = parseCandidates(readFileSync(join(fixtures().roots.codexHome!, 'memories', 'MEMORY.md'), 'utf8'));
  assert.deepEqual(c.map((x) => x.text), [
    '回复默认用中文，先给结论。', '测试只用 deepseek 或 MiniMax， 不用 Claude 系列。', '项目用 pnpm 管理依赖。',
    '部署密钥是 sk-abcdefghijklmnopqrstuvwxyz012345', '一段普通的说明文字， 跨两行。',
  ]);
  assert.equal(c[0]?.section, 'User preferences');
  assert.deepEqual(parseCandidates('甲\n§\n乙\n').map((x) => x.text), ['甲', '乙']);
});

test('scan lists every tool, suggests targets, flags threats and long entries, and leaves sources untouched', () => {
  const { roots, files } = fixtures();
  const before = files.map(digest);
  const labels = listImportFiles(roots).map((f) => f.label);
  assert.deepEqual(labels, [
    'Codex · MEMORY.md', 'Codex · AGENTS.md', 'Claude Code · CLAUDE.md', 'Claude Code · p1/user_profile.md', 'Factory · memories.md',
    'OpenMausBot · 小助手 · MEMORY.md', 'OpenMausBot · 小助手 · log/2026-11-27.md',
  ]);
  put(join(roots.factoryHomes![0]!, 'memory', 'huge.md'), `- ${'长'.repeat(3000)}\n`);
  const sources = scanImportSources(roots, { memory: 2200, user: 1375 }, { maxFileBytes: 100_000, maxCandidates: 3 });
  const codex = sources.find((s) => s.label === 'Codex · MEMORY.md')!;
  assert.equal(codex.candidates.length, 3);
  assert.equal(codex.omitted, 2);
  assert.equal(codex.candidates[0]?.target, 'user');
  assert.equal(codex.candidates[2]?.target, 'memory');
  const claudeProfile = sources.find((s) => s.label.endsWith('user_profile.md'))!;
  assert.equal(claudeProfile.candidates[0]?.target, 'user');
  const huge = sources.find((s) => s.label.endsWith('huge.md'))!;
  assert.match(huge.candidates[0]?.problem ?? '', /超过/);
  const all = scanImportSources(roots);
  assert.match(all.find((s) => s.label === 'Codex · MEMORY.md')!.candidates.find((c) => c.text.includes('sk-'))!.problem ?? '', /API 密钥/);
  const tooBig = scanImportSources(roots, undefined, { maxFileBytes: 10 });
  assert.ok(tooBig.every((s) => s.error && s.candidates.length === 0));
  assert.deepEqual(files.map(digest), before, 'scanning never modifies a source');
});

test('apply adds through the normal checks and reports overflow, duplicates and rejections without truncating', async () => {
  const runtime = join(temp, 'runtime');
  mkdirSync(runtime, { recursive: true });
  const results = await applyImport(runtime, [
    { text: '用简体中文回复', target: 'user', sourcePath: 'C:/x/CLAUDE.md' },
    { text: '用简体中文回复', target: 'user' },
    { text: '密钥 sk-abcdefghijklmnopqrstuvwxyz012345', target: 'memory' },
    { text: '甲'.repeat(1370), target: 'user' },
    { text: '住在上海', target: 'user' },
  ], { memory: 2200, user: 1375 });
  assert.deepEqual(results.map((r) => r.status), ['added', 'duplicate', 'rejected', 'overflow', 'added']);
  assert.match(results[3]!.message, /超出/);
  const user = readMemory(runtime).user;
  assert.equal(user, '用简体中文回复\n§\n住在上海');
  assert.doesNotMatch(user, /甲/, 'an overflowing entry is not written in part');
});

test('memory import is inert without a named source and reads only the selected source type', () => {
  const zcode = join(temp, 'explicit-zcode');
  const outside = join(temp, 'outside-zcode');
  const wanted = put(join(zcode, 'agent-memory', 'agent.md'), '- 明确指定的来源\n');
  put(join(outside, 'agent-memory', 'other.md'), '- 未选择的来源\n');
  assert.deepEqual(scanImportSources(), []);
  assert.equal(explicitImportRoots('zcode', 'agent-memory'), null);
  assert.equal(explicitImportRoots('unknown', zcode), null);
  assert.deepEqual(scanImportSources(explicitImportRoots('zcode', zcode)!).map(source => source.path), [wanted]);
});
