/** Engine wiring of the video gate: extension toolGuard denies main-session calls before approval, driven by the faux provider. */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import { videoSuite } from '../../src/chat/video.ts';
import type { ChatEvent, ModelCatalog, ModelInfo, Turn } from '../../src/chat/types.ts';
import type { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxProviderHandle } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { tmpRoot } from '../helpers/platform.ts';

const root = `${tmpRoot}/harness-chat-engine-video-` + process.pid;
mkdirSync(root, { recursive: true });
after(() => rmSync(root, { recursive: true, force: true }));

function catalog(faux: FauxProviderHandle): ModelCatalog {
  const info: ModelInfo = { id: 'faux/faux-1', label: 'Faux', source: 'custom', providerId: 'faux', api: 'openai-completions', toolCall: true,
    reasoning: false, vision: false, contextWindow: 128000, maxOutputTokens: 4096, pricing: null };
  return {
    list: () => [info], get: (id) => (id === info.id ? info : null), refresh: async () => [info], pick: () => info,
    register: async (runtime) => { const r = runtime as ModelRuntime; r.registerNativeProvider(faux.provider); return r.getModel('faux', 'faux-1'); },
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
    testProvider: async () => ({ ok: true, detail: '', models: [] }), start() {}, stop() {},
  };
}

function turnEnd(bus: ReturnType<typeof createEventBus>, turnId: string): Promise<Turn> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { off(); reject(new Error('timed out waiting for turn end')); }, 20000);
    const off = bus.subscribe((e: ChatEvent) => {
      if (e.type === 'turn' && e.turn.id === turnId && e.turn.status !== 'running') { clearTimeout(timer); off(); resolve(e.turn); }
    });
  });
}

test('the main session cannot write into a video project final folder before the preview is approved', async () => {
  const project = join(root, 'project');
  const mediaRoot = join(root, 'projects', 'video');
  mkdirSync(project, { recursive: true });
  mkdirSync(join(mediaRoot, 'demo', 'final'), { recursive: true });
  const runtime = join(root, 'runtime');
  const faux = fauxProvider({ provider: 'faux', api: 'faux', tokensPerSecond: 5000, models: [{ id: 'faux-1', input: ['text'] }] });
  const bus = createEventBus();
  const store = openChatStore(runtime);
  const settings = { ...defaultSettings(), media: { projectsRoot: mediaRoot } };
  const suite = videoSuite({ getSettings: () => settings, media: () => ({ hyperframes: null, hyperframesHome: null, node: process.execPath, ffmpeg: null, ffprobe: null, python: null, whisperModel: null, gsap: null, cacheRoot: null, missing: [] }) });
  const engine = createChatEngine({ runtime, store, bus, models: catalog(faux), settings: () => settings, extensions: [suite.extension] });
  const conversation = engine.createConversation({ project, permission: 'full' });
  const target = join(mediaRoot, 'demo', 'final', 'demo.mp4');
  const allowed = join(mediaRoot, 'demo', 'brief.md');
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('write', { path: target, content: 'x' }), fauxToolCall('write', { path: allowed, content: 'brief' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('写入被拒绝。'),
  ]);
  const { turnId } = await engine.send(conversation.id, { text: '把成片写进 final' });
  const turn = await turnEnd(bus, turnId);
  assert.equal(turn.status, 'done');
  assert.equal(existsSync(target), false);
  assert.equal(existsSync(allowed), true, 'other project files are not gated');
  const denied = turn.blocks.find((b) => b.kind === 'tool' && b.status === 'denied');
  assert.ok(denied && denied.kind === 'tool' && /确认预览之后/u.test(denied.result), JSON.stringify(turn.blocks.map((b) => b.kind === 'tool' ? [b.status, b.result] : b.kind)));
  await engine.close();
  store.db.close();
});
