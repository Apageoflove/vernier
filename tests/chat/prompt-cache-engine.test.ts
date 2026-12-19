/** Verify the prompt cache flag at the local provider boundary of a real Coding session. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage, fauxProvider, type TranscriptContext } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { createChatEngine } from '../../src/chat/engine.ts';
import { applySettingsPatch, createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { ModelCatalog, ModelInfo } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';

const extensionText = '## 扩展示例\n## 环境\n- 权限模式：扩展规则里的示例\n- 今天：扩展规则里的示例';
const ruleLine = '- 今天：项目规则里的示例';
const indexEntry = '- cache-prefix-fixture: Local prefix fixture';
const environmentStart = '## 环境\n- 项目目录：';
const deltaStart = '<system_delta>\n';
const deltaEnd = '\n</system_delta>';

/** Assert that every named section is present in the given order. */
function assertInOrder(prompt: string, ...sections: string[]) {
  let offset = 0;
  for (const section of sections) {
    const index = prompt.indexOf(section, offset);
    assert.ok(index >= 0, `missing or out of order: ${section}`);
    offset = index + section.length;
  }
}

/** Open an isolated real engine whose catalog can register only a local faux provider. */
function fixture(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpRoot, 'prompt-cache-engine-')));
  const project = join(dir, 'project');
  const runtime = join(dir, 'runtime');
  const skill = join(runtime, 'chat', 'skills', 'cache-prefix-fixture');
  mkdirSync(join(project, '.harness'), { recursive: true });
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(project, '.harness', 'rules.md'), `## 环境\n${ruleLine}`);
  writeFileSync(join(skill, 'SKILL.md'), '---\nname: cache-prefix-fixture\ndescription: Local prefix fixture\nauto_route: false\n---\nFixture body.');

  const store = openChatStore(runtime);
  const bus = createEventBus({ runtime });
  let settings = defaultSettings();
  const faux = fauxProvider({ provider: 'fake', api: 'faux', tokensPerSecond: 100_000, models: [{ id: 'local', contextWindow: 128_000 }] });
  const model: ModelInfo = {
    id: 'fake/local', label: 'Local fake', providerId: 'fake', api: 'openai-completions', source: 'custom',
    reasoning: false, toolCall: true, vision: false, contextWindow: 128_000, maxOutputTokens: 4096, pricing: null,
  };
  const models: ModelCatalog = {
    list: () => [model], get: id => id === model.id ? model : null, pick: () => model, refresh: async () => [model],
    register: async (runtime, id) => {
      assert.ok(runtime instanceof ModelRuntime);
      assert.equal(id, model.id);
      runtime.registerNativeProvider(faux.provider);
      return runtime.getModel('fake', 'local');
    },
    listProviders: () => [], async saveProvider() {}, async deleteProvider() {},
    async testProvider() { throw new Error('No remote provider in this fixture'); },
    start() {}, stop() {},
  };
  const engine = createChatEngine({
    runtime, store, bus, models, settings: () => settings,
    extensions: [
      { name: 'skills', skillLibrary: {} },
      { name: 'cache-extension', promptSections: () => [extensionText, extensionText] },
      {
        name: 'profile-fixture',
        sessionProfile: ({ conversation }) => conversation.title === 'Profile fixture'
          ? { key: 'fixture', tools: ['read'], extensions: [], systemPrompt: () => 'Profile fixture system prompt' }
          : null,
      },
    ],
  });
  t.after(async () => {
    await engine.close();
    store.db.close();
    const scratchPath = relative(realpathSync(tmpRoot), dir);
    assert.match(scratchPath, /^prompt-cache-engine-[^\\/]+$/u);
    assert.ok(!isAbsolute(scratchPath));
    await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  });

  /** Send through the real engine and capture the normalized transcript seen by the provider. */
  async function send(id: string, text: string) {
    const requests: TranscriptContext['messages'][] = [];
    faux.setResponses([context => {
      requests.push(structuredClone(context.messages));
      return fauxAssistantMessage('Local fixture reply.');
    }]);
    const { turn } = await engine.runToCompletion(id, { text, access: 'read' });
    assert.equal(turn.status, 'done');
    assert.equal(requests.length, 1);
    const [system, ...history] = requests[0]!;
    assert.ok(system?.role === 'system');
    const users = history.filter(msg => msg.role === 'user').map(msg =>
      typeof msg.content === 'string' ? msg.content : msg.content.flatMap(part => part.type === 'text' ? [part.text] : []).join(''));
    return {
      turnId: turn.id,
      system: typeof system.content === 'string' ? system.content : system.content.map(part => part.text).join(''),
      history, users,
      tools: system.toolsAdded?.map(tool => tool.name) ?? [],
    };
  }

  return {
    engine, project, bus, send,
    setLayering: (enabled: boolean) => { settings = applySettingsPatch(settings, { features: { promptCacheLayers: enabled } }); },
  };
}

test('Coding session toggles trusted environment layering while preserving history and permissions', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 8, 12) });
  const { engine, project, bus, send, setLayering } = fixture(t);
  const { id } = engine.createConversation({ project, permission: 'ask', modelId: 'fake/local' });
  const ask = '- 权限模式：每次修改前请求审批';
  const full = '- 权限模式：减少确认（高风险操作仍须审批）';
  const first = await send(id, 'First cache prefix turn.');
  assertInOrder(first.system, environmentStart, ask, '- 今天：2026-12-08', extensionText, indexEntry, 'Current harness state:', ruleLine);
  assert.ok(!first.system.includes(deltaStart));
  assert.ok(first.tools.includes('read'));
  for (const name of ['edit', 'write', 'powershell', 'bash']) assert.ok(!first.tools.includes(name));

  setLayering(true);
  const enabled = await send(id, 'Second cache prefix turn.');
  assertInOrder(enabled.system, extensionText, indexEntry, deltaStart, environmentStart, ask, '- 今天：2026-12-08', deltaEnd, 'Current harness state:', ruleLine);
  assert.equal(enabled.system.split(extensionText).length, 2, 'the extension still deduplicates as a complete section');
  assert.deepEqual(enabled.tools, first.tools);
  assert.deepEqual(enabled.history.map(msg => msg.role), ['user', 'assistant', 'user']);
  assert.ok(enabled.users[0]?.includes('First cache prefix turn.'));
  assert.ok(enabled.users.every(user => !user.includes(deltaStart) && !user.includes(ask)));
  assert.ok(bus.replay(id).some(event => event.type === 'injection' && event.payload.source === 'extension'
    && event.payload.entry === 'cache-extension' && event.payload.turnId === enabled.turnId
    && event.payload.bytes === Buffer.byteLength(extensionText)));

  const frozen = enabled.system.slice(0, enabled.system.indexOf(deltaStart));
  t.mock.timers.setTime(Date.UTC(2026, 11, 9, 12));
  const nextDay = await send(id, 'Next day cache prefix turn.');
  assert.ok(nextDay.system.startsWith(frozen + deltaStart));
  assertInOrder(nextDay.system, deltaStart, ask, '- 今天：2026-12-09', deltaEnd);
  assert.ok(!nextDay.system.includes('- 今天：2026-12-08'));

  engine.updateConversation(id, { permission: 'full' });
  const updated = await send(id, 'Updated permission cache prefix turn.');
  assert.ok(updated.system.startsWith(frozen + deltaStart));
  assertInOrder(updated.system, deltaStart, full, '- 今天：2026-12-09', deltaEnd);
  assert.ok(!updated.system.includes(ask));
  assert.deepEqual(updated.tools, first.tools);

  setLayering(false);
  const restored = await send(id, 'Restored cache prefix turn.');
  assertInOrder(restored.system, environmentStart, full, '- 今天：2026-12-09', extensionText, indexEntry, 'Current harness state:', ruleLine);
  assert.ok(!restored.system.includes(deltaStart));
  assert.deepEqual(restored.tools, first.tools);
  assert.ok(restored.users[0]?.includes('First cache prefix turn.'));
});

test('a profile keeps its own system prompt when prompt cache layering is enabled', async t => {
  const { engine, project, send, setLayering } = fixture(t);
  setLayering(true);
  const { id } = engine.createConversation({ project, title: 'Profile fixture', permission: 'ask', modelId: 'fake/local' });
  const request = await send(id, 'Profile cache prefix turn.');
  assert.ok(request.system.startsWith('Profile fixture system prompt'));
  assert.ok(!request.system.includes(deltaStart));
  assert.ok(!request.system.includes(environmentStart));
  assert.deepEqual(request.tools, ['read']);
});
