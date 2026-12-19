/**
 * Phase B / Prompt Caching: the four-layer structure and the three prefix hashes.
 *
 * Red before Phase B lands, green after. Nothing here may be weakened or skipped.
 *
 * What exists today (see F:\harness\tmp\phaseB-forensics.md):
 *   - `src/chat/cache-usage.ts` already observes cache reads and hashes a per-process request domain
 *     (`requestCacheDomain()`), so the measurement side must not be rebuilt.
 *   - `toolsHash` / `systemHash` / `prefixMessagesHash` are ABSENT across src/.
 *   - `cache_miss_diagnosed` and its reason enum are ABSENT.
 *   - `system_delta` is ABSENT: the only dynamic append is a Stop-hook `custom_message`
 *     (engine-tools.ts:309), which is not a system-prompt delta.
 *
 * Why that matters: `buildSystemPrompt()` (src/chat/prompts.ts:130-153) builds ONE string that
 * interleaves the frozen core with volatile facts — the current date (`:146`), the project path (`:142`),
 * the tool-name list (`:143`), the permission mode (`:145`) and the shell label (`:144`). Any one of
 * those changing invalidates the whole prefix, so the cached portion is only whatever happens to sit
 * before the first volatile line.
 *
 * The four layers, in order, are:
 *   1. deterministic Tools
 *   2. frozen core System
 *   3. project static rules
 *   4. append-only Messages
 * Dynamic content must be appended as `<system_delta>`, never spliced into layers 1-3.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderSystemDelta } from '../../src/chat/prompt-cache.ts';
import { buildFrozenSystemPrompt, buildSystemPrompt, renderSystemEnvironment, type SystemPromptInput } from '../../src/chat/prompts.ts';
import { defaultSettings } from '../../src/chat/store.ts';

/** The seven reasons a prefix cache can miss. A miss must be explained, never just observed. */
export const CACHE_MISS_REASONS = [
  'first_request',
  'tools_changed',
  'system_changed',
  'prefix_messages_changed',
  'model_changed',
  'ttl_expired',
  'provider_evicted',
] as const;
export type CacheMissReason = typeof CACHE_MISS_REASONS[number];

type CacheKeyInput = {
  tools: readonly unknown[];
  system: string;
  prefixMessages: readonly unknown[];
  modelId: string;
};

type CacheKeys = { toolsHash: string; systemHash: string; prefixMessagesHash: string };

async function load(): Promise<Record<string, unknown>> {
  return await import('../../src/chat/prompt-cache.ts') as Record<string, unknown>;
}

test('B-P01 src/chat/prompt-cache.ts exports computePrefixKeys', async () => {
  const mod = await load();
  const compute = mod.computePrefixKeys as ((input: CacheKeyInput) => CacheKeys) | undefined;
  assert.equal(typeof compute, 'function', 'prompt-cache.ts must export computePrefixKeys');
});

test('B-P02 identical input produces identical hashes', async () => {
  const { computePrefixKeys } = await load() as { computePrefixKeys: (i: CacheKeyInput) => CacheKeys };
  const input: CacheKeyInput = {
    tools: [{ name: 'read' }, { name: 'write' }],
    system: 'frozen core',
    prefixMessages: [{ role: 'user', text: 'a' }],
    modelId: 'm1',
  };
  assert.deepEqual(computePrefixKeys(input), computePrefixKeys(input), 'hashing must be deterministic');
});

test('B-P03 a tool-array change changes toolsHash and nothing else', async () => {
  const { computePrefixKeys } = await load() as { computePrefixKeys: (i: CacheKeyInput) => CacheKeys };
  const base: CacheKeyInput = { tools: [{ name: 'read' }], system: 's', prefixMessages: [], modelId: 'm1' };
  const changed = computePrefixKeys({ ...base, tools: [{ name: 'read' }, { name: 'write' }] });
  const same = computePrefixKeys(base);
  assert.notEqual(changed.toolsHash, same.toolsHash, 'a tool change must move toolsHash');
  assert.equal(changed.systemHash, same.systemHash, 'a tool change must not move systemHash');
  assert.equal(changed.prefixMessagesHash, same.prefixMessagesHash, 'a tool change must not move prefixMessagesHash');
});

test('B-P04 a system-prompt change changes systemHash and nothing else', async () => {
  const { computePrefixKeys } = await load() as { computePrefixKeys: (i: CacheKeyInput) => CacheKeys };
  const base: CacheKeyInput = { tools: [], system: 's1', prefixMessages: [], modelId: 'm1' };
  const changed = computePrefixKeys({ ...base, system: 's2' });
  const same = computePrefixKeys(base);
  assert.notEqual(changed.systemHash, same.systemHash);
  assert.equal(changed.toolsHash, same.toolsHash);
  assert.equal(changed.prefixMessagesHash, same.prefixMessagesHash);
});

test('B-P05 appending a message changes prefixMessagesHash and nothing else', async () => {
  const { computePrefixKeys } = await load() as { computePrefixKeys: (i: CacheKeyInput) => CacheKeys };
  const base: CacheKeyInput = { tools: [], system: 's', prefixMessages: [{ role: 'user', text: 'a' }], modelId: 'm1' };
  const appended = computePrefixKeys({ ...base, prefixMessages: [...base.prefixMessages, { role: 'assistant', text: 'b' }] });
  const same = computePrefixKeys(base);
  assert.notEqual(appended.prefixMessagesHash, same.prefixMessagesHash, 'an appended message must move the prefix hash');
  assert.equal(appended.toolsHash, same.toolsHash, 'appending a message must not move toolsHash');
  assert.equal(appended.systemHash, same.systemHash, 'appending a message must not move systemHash');
});

test('B-P06 tool ORDER is part of the hash, so a reordered array is a different prefix', async () => {
  const { computePrefixKeys } = await load() as { computePrefixKeys: (i: CacheKeyInput) => CacheKeys };
  const a = computePrefixKeys({ tools: [{ name: 'read' }, { name: 'write' }], system: 's', prefixMessages: [], modelId: 'm' });
  const b = computePrefixKeys({ tools: [{ name: 'write' }, { name: 'read' }], system: 's', prefixMessages: [], modelId: 'm' });
  assert.notEqual(a.toolsHash, b.toolsHash, 'reordering tools changes the prefix the provider sees');
});

test('B-P07 hashes are 64-character hex, so they can be stored and compared', async () => {
  const { computePrefixKeys } = await load() as { computePrefixKeys: (i: CacheKeyInput) => CacheKeys };
  const keys = computePrefixKeys({ tools: [{ name: 'read' }], system: 's', prefixMessages: [{ role: 'user', text: 'a' }], modelId: 'm' });
  for (const [name, value] of Object.entries(keys)) {
    assert.match(value, /^[0-9a-f]{64}$/, `${name} must be 64-char lowercase hex`);
  }
});

test('B-P08 diagnoseCacheMiss explains a miss with exactly one of the seven reasons', async () => {
  const mod = await load();
  const diagnose = mod.diagnoseCacheMiss as ((prev: CacheKeys & { modelId: string }, next: CacheKeys & { modelId: string }) => CacheMissReason | null) | undefined;
  assert.equal(typeof diagnose, 'function', 'prompt-cache.ts must export diagnoseCacheMiss');
  if (!diagnose) throw new Error('prompt-cache.ts must export diagnoseCacheMiss');
  const reasons = mod.CACHE_MISS_REASONS as readonly string[] | undefined;
  assert.ok(Array.isArray(reasons), 'prompt-cache.ts must export CACHE_MISS_REASONS');
  assert.deepEqual([...(reasons ?? [])].sort(), [...CACHE_MISS_REASONS].sort(), 'the enum must be exactly these seven');
});

test('B-P09 an unchanged prefix diagnoses as null, not as a spurious miss', async () => {
  const mod = await load() as {
    computePrefixKeys: (i: CacheKeyInput) => CacheKeys;
    diagnoseCacheMiss: (p: CacheKeys & { modelId: string }, n: CacheKeys & { modelId: string }) => CacheMissReason | null;
  };
  const keys = mod.computePrefixKeys({ tools: [{ name: 'read' }], system: 's', prefixMessages: [], modelId: 'm' });
  assert.equal(mod.diagnoseCacheMiss({ ...keys, modelId: 'm' }, { ...keys, modelId: 'm' }), null,
    'an identical prefix must not report a miss');
});

test('B-P10 each kind of change is attributed to its own reason', async () => {
  const mod = await load() as {
    computePrefixKeys: (i: CacheKeyInput) => CacheKeys;
    diagnoseCacheMiss: (p: CacheKeys & { modelId: string }, n: CacheKeys & { modelId: string }) => CacheMissReason | null;
  };
  const base: CacheKeyInput = { tools: [{ name: 'read' }], system: 's', prefixMessages: [{ role: 'user', text: 'a' }], modelId: 'm' };
  const prev = { ...mod.computePrefixKeys(base), modelId: 'm' };
  const cases: Array<[string, Partial<CacheKeyInput>, CacheMissReason]> = [
    ['tools', { tools: [{ name: 'read' }, { name: 'write' }] }, 'tools_changed'],
    ['system', { system: 's2' }, 'system_changed'],
    ['prefixMessages', { prefixMessages: [{ role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }] }, 'prefix_messages_changed'],
  ];
  for (const [label, patch, expected] of cases) {
    const next = { ...mod.computePrefixKeys({ ...base, ...patch }), modelId: 'm' };
    assert.equal(mod.diagnoseCacheMiss(prev, next), expected, `${label} change must be attributed to ${expected}`);
  }
  const modelChanged = { ...mod.computePrefixKeys(base), modelId: 'm2' };
  assert.equal(mod.diagnoseCacheMiss(prev, modelChanged), 'model_changed', 'a model switch is its own reason');
});

test('B-P11 a first request is its own reason, not an unexplained miss', async () => {
  const mod = await load() as {
    computePrefixKeys: (i: CacheKeyInput) => CacheKeys;
    diagnoseCacheMiss: (p: (CacheKeys & { modelId: string }) | null, n: CacheKeys & { modelId: string }) => CacheMissReason | null;
  };
  const next = { ...mod.computePrefixKeys({ tools: [], system: 's', prefixMessages: [], modelId: 'm' }), modelId: 'm' };
  assert.equal(mod.diagnoseCacheMiss(null, next), 'first_request',
    'having no previous prefix is a first request, not a regression');
});

test('B-P12 only typed environment facts move out of the frozen system prompt', (context) => {
  const date = Date.UTC(2026, 11, 8);
  context.mock.timers.enable({ apis: ['Date'], now: date });
  const projectRules = '## 规则\n- 今天：由项目规则说明\n- 项目目录：示例路径';
  const extension = '## 流程\n- 权限模式：扩展示例\n\n\n  流程正文';
  const input: SystemPromptInput = {
    conversation: {
      id: 'prompt-cache-fixture', title: 'fixture', project: 'F:/k1a-project', modelId: null, mode: 'chat',
      permission: 'ask', thinking: 'medium', pinned: false, archived: false, origin: 'user',
      createdAt: new Date(date).toISOString(), updatedAt: new Date(date).toISOString(), lastStatus: 'idle', unread: false,
    },
    soul: '系统主体', sections: [extension, extension], agentsMd: projectRules, access: 'read',
    settings: { ...defaultSettings(), protectedRoots: ['F:/k1a-protected'] }, toolNames: ['read', 'powershell', 'write'],
    shellLabel: 'PowerShell test shell',
  };
  const frozen = buildFrozenSystemPrompt(input);
  assert.ok(frozen.includes(projectRules));
  assert.equal(frozen.split(extension).length, 2, 'the literal extension text is preserved and deduplicated');
  assert.ok(frozen.includes('## 只读模式'));
  assert.ok(frozen.includes('F:/k1a-protected'));
  assert.ok(!frozen.includes('## 环境'));
  assert.ok(!frozen.includes(input.conversation.project));
  assert.ok(!frozen.includes('2026-12-08'));

  const environment = renderSystemEnvironment({
    project: input.conversation.project, permission: input.conversation.permission, toolNames: input.toolNames, shellLabel: input.shellLabel,
  });
  assert.match(renderSystemDelta(environment), /^<system_delta>\n## 环境\n[\s\S]+\n<\/system_delta>$/u);
  assert.match(environment, /- 项目目录：F:\/k1a-project.*\n- 可用工具：read, powershell, write\n- 命令行：PowerShell test shell\n- 权限模式：每次修改前请求审批\n- 今天：2026-12-08$/u);

  const legacy = buildSystemPrompt(input);
  assert.ok(legacy.indexOf(environment) >= 0 && legacy.indexOf(environment) < legacy.indexOf('## 只读模式'));
  assert.ok(legacy.indexOf('## 只读模式') < legacy.indexOf(projectRules) && legacy.indexOf(projectRules) < legacy.indexOf(extension));
  assert.ok(!buildFrozenSystemPrompt({ ...input, rulesInState: true }).includes(projectRules));
});
