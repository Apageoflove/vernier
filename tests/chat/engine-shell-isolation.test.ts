/** Verify that the actual Coding tool gate refuses an opaque command if MXC is unavailable. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { publicResearchExtension } from '../../src/chat/public-research.ts';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { ModelCatalog, ModelInfo, Turn } from '../../src/chat/types.ts';
import { isWindows, tmpRoot } from '../helpers/platform.ts';

for (const decision of ['headless','deny','allow'] as const)
test('full automatic permission cannot launch an opaque local interpreter without containment or one-time approval / '+decision,
  { skip: !isWindows, timeout: 15_000 }, async t => {
    const prior = process.env.HARNESS_WINDOWS_MXC_EXE;
    delete process.env.HARNESS_WINDOWS_MXC_EXE;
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
    const research=publicResearchExtension();
    let searched=0;
    // Exercise the actual registered tool and the interactive engine gate without spending remote quota.
    const engine = createChatEngine({ extensions:[{...research,tools:ctx=>research.tools!(ctx).map(tool=>({...tool,
      async execute(){searched++;return {content:[{type:'text' as const,text:'local permission receipt'}],details:{}};}
    }))}], interactiveShellApproval: decision !== "headless", runtime, store, bus, models, settings: () => settings });
    t.after(async () => {
      if (prior === undefined) delete process.env.HARNESS_WINDOWS_MXC_EXE;
      else process.env.HARNESS_WINDOWS_MXC_EXE = prior;
      await engine.close();
      store.db.close();
      rmSync(root, { recursive: true, force: true });
    });
    const conversation = engine.createConversation({ project, permission: 'all', modelId: info.id });
    const done = Promise.withResolvers<Turn>();
    t.after(bus.subscribe(event => {
      if (event.type === 'turn' && event.turn.conversationId === conversation.id &&
          event.turn.status !== 'running') done.resolve(event.turn);
    }));
    let approvals=0;
    t.after(bus.subscribe(e=>{
      if (e.type!=='block'||e.block.kind!=='approval'||e.block.decision!=='pending') return;
      const card=e.block;
      approvals++;
      assert.equal(card.allowAlwaysPrefix,undefined);
      assert.match(card.summary,/仅本次/);
      queueMicrotask(()=> engine.resolveApproval(card.approvalId,decision==='allow'?'allow':'deny'));
    }));
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall('public_research_search',{query:'tencentcloud octop GitHub document processing RAG'},{id:'lookup'}),{stopReason:'toolUse'}),
      fauxAssistantMessage(fauxToolCall('powershell', { command: "Write-Output 'shell-ok'; Get-Date -Format 'HH:mm:ss'" }, { id: 'literal' }),
        { stopReason: 'toolUse' }),
      fauxAssistantMessage(fauxToolCall('powershell', { command: "node -e 'console.log(123)'" }, { id: 'opaque' }),
        { stopReason: 'toolUse' }),
      fauxAssistantMessage('Fixture done.'),
    ]);
    await engine.send(conversation.id, { text: '本地测试夹具' });
    const turn = await done.promise;
    const literal = turn.blocks.find(block => block.kind === 'tool' && block.id === 'tool:literal');
    const opaque = turn.blocks.find(block => block.kind === 'tool' && block.id === 'tool:opaque');
    assert.equal(literal?.kind === 'tool' && literal.status, 'done');
    assert.equal(searched,1);
    assert.equal(approvals,decision==='headless'?0:1);
    assert.equal(opaque?.kind === 'tool' && opaque.status, decision==='allow'?'done':'denied');
    if (decision!=='headless') return;
    assert.match(opaque?.kind === 'tool' ? opaque.result ?? '' : '', /隔离后端/);
  });
