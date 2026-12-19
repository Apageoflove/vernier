/** Cover hosted learning, one-shot answers and the real native interpreter path. */
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { ModelCatalog, ModelInfo, Turn } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';

/** Isolate both the working project and the store. */
function fixture(t: import('node:test').TestContext) {
    const root = mkdtempSync(join(tmpRoot, 'engine-opaque-'));
    const project = join(root, 'project');
    const runtime = join(root, 'runtime');
    mkdirSync(project);
    mkdirSync(runtime);
    const settings = defaultSettings();
    settings.shell = 'powershell';
    const bus = createEventBus({ runtime });
    const store = openChatStore(runtime);
    const faux = fauxProvider({ provider: 'opaque-fixture', api: 'faux', tokensPerSecond: 9000, models: [{ id: 'm' }] });
    const info: ModelInfo = { id: 'opaque-fixture/m', label: 'Fixture', source: 'custom', providerId: 'opaque-fixture',
      api: 'openai-completions', toolCall: true, reasoning: false, vision: false, contextWindow: 128000,
      maxOutputTokens: 4096, pricing: null };
    const models: ModelCatalog = {
      list: () => [info], refresh: async () => [info], get: id => id === info.id ? info : null, pick: () => info,
      register: async target => {
        const runtime = target as ModelRuntime;
        runtime.registerNativeProvider(faux.provider);
        return runtime.getModel(info.providerId, 'm');
      },
      listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
      testProvider: async () => ({ ok: true, detail: '', models: [] }), start() {}, stop() {},
    };
    const engine = createChatEngine({ runtime, store, bus, models, settings: () => settings });
    t.after(async () => {
      await engine.close();
      store.db.close();
      rmSync(root, { recursive: true, force: true });
    });
    const conversation = engine.createConversation({ project, permission: 'all', modelId: info.id });
    writeFileSync(join(project, 'main.ts'), 'export function handleId() { return 1 }');
    return {engine, store, faux, conversation, project};
}

for (const skip of [false, true]) test('host awaits real code evidence, settles once, skip=' + skip, {timeout: 16000}, async t => {
  const {engine, conversation: {id}, faux, store} = fixture(t);
  const text = '修复 main.ts 里的功能异常并补上测试';
  faux.setResponses([fauxAssistantMessage('第一轮完成'), fauxAssistantMessage('同一目标继续')]);
  const {turnId} = await engine.send(id, {text});
  await t.waitFor(() => assert.equal(store.getConversation(id)?.lastStatus,'awaiting-answer'), {timeout:4800});
  const question = engine.getConversation(id).turns.at(-1)?.blocks.find(b => b.kind === 'question');
  assert.ok(question?.kind === 'question');
  assert.match(question.question,/main.ts:1 声明了 handleId/);
  const reply = skip ? {text: '跳过，直接执行', questionId:question.questionId} : {text:'我希望了解边界判断'};
  assert.equal((await engine.send(id,reply)).turnId, turnId);
  await t.waitFor(() => assert.notEqual(engine.getConversation(id).turns.at(-1)?.status,'running'), {timeout:4600});
  const turn = engine.getConversation(id).turns.at(-1)!;
  assert.equal(turn.blocks.some(b => b.kind === 'notice' && b.text.includes('handleId')), !skip);
  await engine.send(id,{text});
  await t.waitFor(() => assert.notEqual(engine.getConversation(id).turns.at(-1)?.status,'running'), {timeout:4600});
  assert.equal(engine.getConversation(id).turns.at(-1)?.blocks.some(b=>b.kind==='question'),false);
});

test('configured Windows MXC runs a contained tool through the actual engine', {skip:!process.env.HARNESS_WINDOWS_MXC_EXE,timeout:17000}, async t=>{
  const {engine,conversation:{id},faux} = fixture(t);
  faux.setResponses([fauxAssistantMessage(fauxToolCall('powershell', {command:'Write-Output ($env:TMPDIR + "/NATIVE_OK")'}, {id:'native'}),{stopReason:'toolUse'}),fauxAssistantMessage('ok')]);
  await engine.send(id,{text:'本机工具测试'});
  await t.waitFor(()=>assert.notEqual(engine.getConversation(id).turns.at(-1)?.status,'running'),{timeout:12000});
  const block = engine.getConversation(id).turns.at(-1)?.blocks.find(b=>b.kind==='tool' && b.id==='tool:native');
  assert.ok(block?.kind==='tool');
  assert.equal(block.status,'done',block.result);
  assert.match(block.result ?? '', /E:.*NATIVE_OK/i);
});
