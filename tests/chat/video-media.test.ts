import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpRoot } from '../helpers/platform.ts';
import { createChatStack } from '../../src/chat/index.ts';
import type { ModelInfo } from '../../src/chat/types.ts';
import { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { wrapToolDefinition } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/core/tools/tool-definition-wrapper.js';
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type JsonObject,
} from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';

type MediaPlan = { request: string; destination: string; revision: string; fields: unknown[]; payload_sha256: string };
type MediaReceipt = { dispatched: boolean | null; settled?: number; task_id?: string; sent_to_cloud: unknown[] | null };

// Real stack, real approvals and MCP transport. Both model and media provider are local fixtures.
test('asset request crosses the production approval gate exactly once with the approved fields', async () => {
  const received: { arguments: JsonObject }[] = [],
    modelId = 'faux/faux-1';
  const body = 'Synthetic shot description, fixture only.';
  const server = createServer(async (req, res) => {
    if (req.method === 'DELETE') {
      res.writeHead(200).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const m = JSON.parse(Buffer.concat(chunks).toString());
    if (m.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    let result;
    if (m.method === 'initialize')
      result = {
        protocolVersion: m.params.protocolVersion,
        serverInfo: { name: 'fixture', version: '1' },
        capabilities: { tools: {} },
      };
    else if (m.method === 'tools/list')
      result = {
        tools: [
          {
            name: 'generate_video',
            inputSchema: {
              type: 'object',
              properties: { prompt: { type: 'string' }, duration: { type: 'number' } },
              required: ['prompt'],
            },
            _meta: { 'harness/fixedPrice': { upperBound: 1, currency: 'CNY' } },
          },
          { name: 'send_mail', inputSchema: { type: 'object' } },
        ],
      };
    else {
      assert.equal(m.method, 'tools/call');
      received.push(m.params);
      result = {
        content: [{ type: 'text', text: 'private provider response' }],
        structuredContent: { task_id: 'fake-1', cost: 0, currency: 'CNY' },
      };
    }
    res
      .writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'fixture' })
      .end(JSON.stringify({ id: m.id, jsonrpc: '2.0', result }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/mcp`;
  const root = mkdtempSync(join(tmpRoot, 'media-channel-')),
    dir = join(root, 'projects', 'clip');
  mkdirSync(join(dir, 'work'), { recursive: true });
  process.env.HARNESS_MAGPIE_URL = 'http://127.0.0.1:1';
  const stack = await createChatStack(join(root, 'runtime'));
  try {
    const faux = fauxProvider({
      provider: 'faux',
      api: 'faux',
      tokensPerSecond: 10000,
      models: [{ id: 'faux-1', input: ['text'] }],
    });
    const info: ModelInfo = {
      id: modelId,
      label: 'Faux',
      source: 'custom',
      providerId: 'faux',
      api: 'openai-completions',
      toolCall: true,
      reasoning: false,
      vision: false,
      contextWindow: 128000,
      maxOutputTokens: 4096,
      pricing: null,
    };
    Object.assign(stack.models, {
      pick: () => info,
      get: () => info,
      waitForInitialModel: async () => {},
      register: async (runtime: unknown) => {
        assert.ok(runtime instanceof ModelRuntime);
        runtime.registerNativeProvider(faux.provider);
        return runtime.getModel('faux', 'faux-1');
      },
    });
    stack.settings.update({ media: { projectsRoot: join(root, 'projects') } });
    assert.ok(stack.engine.extensionContext);
    const c = stack.engine.createConversation({ project: dir, modelId, permission: 'full' }),
      ctx = stack.engine.extensionContext(c.id);
    const project = {
      slug: 'clip',
      dir,
      conversationId: c.id,
      preview: { cycle: 'one', status: 'approved', budgetCap: 2 },
      cards: {},
    };
    stack.store.setState('video:project:clip', project);
    stack.store.setState(`video:conversation:${c.id}`, ['clip']);
    const child = (role: string) => stack.videoMedia.childTools(ctx, role, () => 'clip');
    const invoke = async (role: string, name: string, args: JsonObject = {}) => {
      const tool = child(role).find((t) => t.name === name);
      assert.ok(tool, name);
      const [part] = (await wrapToolDefinition(tool).execute('unit', args)).content;
      assert.equal(part.type, 'text');
      return part.text;
    };
    const discover = async (): Promise<{ tools: { name: string }[] }[]> =>
      JSON.parse(await invoke('video-director', 'video_media_discover'));
    assert.deepEqual(child('qa-reviewer'), []);
    assert.deepEqual(
      child('video-director').map((t) => t.name),
      ['video_media_discover'],
    );
    stack.plugins.change('minimax', 'install', { trust: true });
    assert.deepEqual(await discover(), []);
    stack.plugins.change('minimax', 'configure', { config: { url } });
    assert.deepEqual(
      (await discover())[0].tools.map((t) => t.name),
      ['generate_video'],
    );
    assert.deepEqual(stack.videoMedia.providers(), ['minimax']);
    const file = join(dir, 'work', 'shot.json');
    const prepare = async (): Promise<MediaPlan> =>
      JSON.parse(
        await invoke('asset-generator', 'video_media_prepare', {
          plugin: 'minimax',
          tool: 'generate_video',
          file: 'shot.json',
        }),
      );
    writeFileSync(file, JSON.stringify({ prompt: body, credentials: 'fixture' }));
    await assert.rejects(prepare);
    writeFileSync(file, JSON.stringify({ prompt: body }));
    const tool = (name: string, args: JsonObject) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: 'toolUse' });
    faux.setResponses([
      tool('Agent', {
        description: '检查媒体',
        subagent_type: 'video-director',
        task: '发现媒体服务，并要求素材角色准备请求',
      }),
      tool('video_media_discover', {}),
      tool('video_worker', {
        project: 'clip',
        description: '准备镜头',
        agent: 'asset-generator',
        task: '用已有的 shot.json 准备请求',
      }),
      tool('video_media_prepare', { plugin: 'minimax', tool: 'generate_video', file: 'shot.json' }),
      fauxAssistantMessage('RESULT: PASS'),
      fauxAssistantMessage('RESULT: PASS'),
      fauxAssistantMessage('完成'),
    ]);
    const delegated = await stack.engine.runToCompletion(c.id, { text: '检查视频外发清单' });
    const nested = JSON.stringify(delegated.turn.blocks);
    assert.match(nested, /video_media_discover/);
    assert.match(nested, /video_media_prepare/);
    const stored = stack.store.db.prepare('SELECT json FROM state WHERE key LIKE ?').all(`video:media:${c.id}:%`);
    assert.equal(stored.length, 1, nested.slice(-2500));
    assert.ok(typeof stored[0].json === 'string');
    const plan: MediaPlan = JSON.parse(stored[0].json);
    assert.equal(plan.destination, new URL(url).origin);
    assert.equal(received.length, 0);
    assert.doesNotMatch(JSON.stringify(plan), /Synthetic shot/);
    let decision: Parameters<typeof stack.engine.resolveApproval>[1] = 'deny';
    const summaries: string[] = [];
    stack.bus.subscribe((e) => {
      if (e.type === 'block' && e.block.kind === 'approval' && e.block.decision === 'pending') {
        summaries.push(e.block.summary);
        const { approvalId } = e.block;
        setImmediate(() => stack.engine.resolveApproval(approvalId, decision));
      }
    });
    async function turn(request: string) {
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall('video_media_dispatch', { request })], { stopReason: 'toolUse' }),
        fauxAssistantMessage('完成'),
      ]);
      return stack.engine.runToCompletion(c.id, { text: '提交媒体请求' });
    }
    await turn(plan.request);
    assert.equal(received.length, 0);
    assert.equal(summaries.length, 1);
    assert.deepEqual(JSON.parse(summaries[0]), plan);
    decision = 'allow';
    await turn(plan.request);
    assert.equal(received.length, 1);
    assert.deepEqual(received[0].arguments, { prompt: body });
    const hash = (s: string) => createHash('sha256').update(s).digest('hex');
    assert.equal(hash(JSON.stringify(received[0].arguments)), plan.payload_sha256);
    const receipt = stack.store.getState<MediaReceipt>(`video:media:${c.id}:${plan.request}`);
    assert.ok(receipt);
    assert.equal(receipt.dispatched, true);
    assert.equal(receipt.settled, 0);
    assert.equal(receipt.task_id, 'fake-1');
    assert.deepEqual(receipt.sent_to_cloud, plan.fields);
    assert.doesNotMatch(JSON.stringify(receipt), /Synthetic shot|private provider/);
    await turn(plan.request);
    assert.equal(received.length, 1);
    faux.setResponses([
      tool('plugin_call', {
        plugin: 'minimax',
        tool: 'generate_video',
        revision: plan.revision,
        arguments: { prompt: 'bypass' },
      }),
      fauxAssistantMessage('完成'),
    ]);
    const generic = await stack.engine.runToCompletion(c.id, { text: '再次检查请求' });
    assert.ok(generic.turn.blocks.some((b) => b.kind === 'tool' && b.status === 'denied'));
    assert.equal(received.length, 1);
    const unfunded = await prepare();
    const record = stack.store.getState<typeof project>('video:project:clip');
    assert.ok(record?.preview);
    stack.store.setState('video:project:clip', { ...record, preview: { ...record.preview, budgetCap: 0 } });
    await turn(unfunded.request);
    assert.equal(received.length, 1);
    assert.equal(stack.store.getState<MediaReceipt>(`video:media:${c.id}:${unfunded.request}`)?.dispatched, false);
    stack.store.setState('video:project:clip', record);
    const stale = await prepare();
    stack.plugins.change('minimax', 'disable', {});
    await turn(stale.request);
    assert.equal(received.length, 1);
    assert.equal(stack.store.getState<MediaReceipt>(`video:media:${c.id}:${stale.request}`)?.dispatched, false);
  } finally {
    await stack.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
