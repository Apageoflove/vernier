import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { tmpRoot } from '../helpers/platform.ts';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createModelCatalog, parseMagpieCatalog } from '../../src/chat/models.ts';
import { MAX_VIDEO_BASE64 } from '../../src/chat/native-video.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { Attachment, CustomProvider } from '../../src/chat/types.ts';

test('local chat completions receives original MP4 after reopen and falls back after model changes', async t => {
  const dir = mkdtempSync(join(tmpRoot, 'native-video-'));
  const runtime = join(dir, 'runtime');
  const project = join(dir, 'project');
  mkdirSync(project);
  const requests: Record<string, unknown>[] = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    if (req.url?.includes('/messages')) {
      res.end(event('message_start', { message: { id: 'local', type: 'message', role: 'assistant', model: 'frames', content: [], usage: { input_tokens: 1, output_tokens: 0 } } }) +
        event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }) + event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'OK' } }) +
        event('content_block_stop', { index: 0 }) + event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }) + event('message_stop', {}));
      return;
    }
    if (req.url?.endsWith('/responses')) {
      const response = { id: 'local', object: 'response', status: 'completed', model: 'frames', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
      res.end(event('response.created', { response: { ...response, status: 'in_progress' } }) + event('response.completed', { response }));
      return;
    }
    assert.ok(req.url?.endsWith('/chat/completions'));
    const chunk = { id: 'local', object: 'chat.completion.chunk', model: 'video', choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] };
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const bus = createEventBus();
  const models = createModelCatalog({ runtime, bus, fetcher: async () => { throw new Error('unexpected catalog fetch'); } });
  const provider: CustomProvider = { id: 'local', name: 'local', template: 'custom', api: 'openai-completions', baseUrl: `http://127.0.0.1:${address.port}/v1`, nativeVideo: true, apiKey: '', headers: {}, enabled: true, models: [{ id: 'video', vision: true, video: true }, { id: 'frames', vision: true }, { id: 'text', vision: false }] };
  const messagesModel = parseMagpieCatalog({ data: [{ id: 'minimax-code/MiniMax-M3.1-Flash', native_endpoints: ['/v1/messages'], modalities: { input: ['text', 'image', 'video'] } }] }).models[0];
  assert.equal(messagesModel.api, 'anthropic-messages');
  assert.equal(messagesModel.nativeVideoScope, undefined);
  await models.saveProvider(provider);
  let store = openChatStore(runtime);
  const open = () => createChatEngine({ runtime, store, bus, models, settings: defaultSettings });
  let engine = open();
  t.after(async () => { await engine.close(); store.db.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); rmSync(dir, { recursive: true, force: true }); });
  const modelId = 'custom:local/video';
  const conversation = engine.createConversation({ project, modelId });
  const bytes = readFileSync(new URL('../fixtures/clip-3s-h264.mp4', import.meta.url));
  const original = { scope: models.get(modelId)!.nativeVideoScope!, dataBase64: bytes.toString('base64') };
  assert.match(original.scope, /^[0-9a-f]{64}$/);
  const path = join(project, 'never-read.mp4');
  const attachment: Attachment = { kind: 'video', mime: 'video/mp4', name: 'clip.mp4', path, sizeBytes: bytes.length, durationSec: 3, original, frames: [{ atSec: 1, mime: 'image/jpeg', dataBase64: '/9j/4AAQSkZJRgABAgAAEAAJAAD//gAPTGF2YzYzLjEuMTAyAP/bAEMACAQEBAQEBQUFBQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJCAgICAkJCgoKDAwLCw4ODhERFP/EAGoAAQEBAAAAAAAAAAAAAAAAAAYDBQEBAQAAAAAAAAAAAAAAAAAAAQIQAAIBAwUBAAMBAAAAAAAAAAIBAwQRBTESAAchEzIGIkERAAICAQQCAwEAAAAAAAAAAAECAwQSBxEFAAYhMRUTFP/AABEIABAAEAMBIgACEQADEQD/2gAMAwEAAhEDEQA/AKdBfrzoMtU151lXNIVNkKcoZgAQC3zd/wCRFo1o0/8AOY3SB7iYtfjLkdr08bjdnbX3S/FvU+Ry+XByy1YyVMcNZEE08akZBGAIQlY7SNJeb22dlrwd0/XY2gTOQzAXPWh9TF23GQoQSj3euw6rV2vx0OmJr6kWrUsLMPoFdUYj+YRjkQHkJjjT82DeiCT8hh2fIVu2ptU+OhpWrEiR+V1asdXecbYVcYosSJnw95KyZHIbZd//2Q==' }] };
  function turnEnd() {
    return new Promise<string>(resolve => {
      const off = bus.subscribe(event => { if (event.type === 'turn' && event.turn.status !== 'running') { off(); resolve(event.turn.status); } });
    });
  }
  async function send(text: string, attachments?: Attachment[]) {
    const end = turnEnd();
    await engine.send(conversation.id, { text, attachments });
    assert.equal(await end, 'done');
    const body = requests.at(-1)!;
    assert.doesNotMatch(JSON.stringify(body), /\[MP4:/);
    return JSON.stringify(body.messages ?? body.input);
  }
  function checkOriginal(wire: string) {
    const parts = JSON.parse(wire).flatMap((m: { role: string; content: unknown }) => m.role === 'user' ? m.content : []);
    const videos = parts.filter((p: { type: string }) => p.type === 'video_url');
    assert.equal(videos.length, 1);
    const url = videos[0].video_url.url;
    assert.ok(url.startsWith('data:video/mp4;base64,'));
    assert.equal(createHash('sha256').update(Buffer.from(url.split(',')[1], 'base64')).digest('hex'), '0ee0db5e28f6ca94fdbe9215d0e0da584f1c09f8e96a217b3b0c913075628538');
  }
  checkOriginal(await send('inspect clip', [attachment]));
  assert.ok(!JSON.stringify(engine.getConversation(conversation.id)).includes(original.dataBase64));
  const sessions = join(runtime, 'chat', 'sessions', conversation.id);
  for (const file of readdirSync(sessions).filter(f => f.endsWith('.jsonl'))) assert.ok(!readFileSync(join(sessions, file), 'utf8').includes(original.dataBase64));
  await engine.close(); store.db.close();
  assert.ok(!readFileSync(join(runtime, 'chat', 'chat.sqlite')).includes(Buffer.from(original.dataBase64)));
  store = openChatStore(runtime); engine = open();
  checkOriginal(await send('continue'));
  const switchTo = (id: string) => engine.updateConversation(conversation.id, { modelId: id });
  const jpeg = attachment.frames[0].dataBase64;
  function checkFrames(wire: string, expected: string[], protocol = 'openai-completions') {
    assert.doesNotMatch(wire, /video_url|data:video|\[MP4:/);
    const received = JSON.parse(wire).flatMap((m: { role: string; content: unknown }) => m.role === 'user' && Array.isArray(m.content) ? m.content : [])
      .flatMap((p: { type: string; image_url?: { url: string } | string; source?: { data: string } }) => {
        if (protocol === 'anthropic-messages' && p.type === 'image') return [p.source!.data];
        if (protocol === 'openai-responses' && p.type === 'input_image') return [(p.image_url as string).split(',')[1]];
        if (protocol === 'openai-completions' && p.type === 'image_url') return [(p.image_url as { url: string }).url.split(',')[1]];
        return [];
      });
    assert.deepEqual(received, expected);
  }
  switchTo('custom:local/frames');
  checkFrames(await send('继续'), [jpeg]);
  await engine.close(); store.db.close(); store = openChatStore(runtime); engine = open();
  checkFrames(await send('重开后继续'), [jpeg]);
  switchTo('custom:local/text');
  const textOnly = await send('仅文字继续');
  checkFrames(textOnly, []);
  assert.match(textOnly, /never-read\.mp4.*仅路径/);
  for (const api of ['anthropic-messages', 'openai-responses'] as const) {
    await models.saveProvider({ ...provider, id: api, api, nativeVideo: false });
    switchTo(`custom:${api}/frames`);
    checkFrames(await send('切换协议继续'), [jpeg], api);
  }
  switchTo(modelId);
  checkOriginal(await send('回到原端点'));
  await models.saveProvider({ ...provider, baseUrl: provider.baseUrl.replace('/v1', '/changed/v1') });
  checkFrames(await send('端点地址已变更'), [jpeg]);
  await models.saveProvider(provider);
  checkOriginal(await send('恢复原地址'));
  // Insert a JPEG comment segment to distinguish each valid frame on the wire.
  const anotherFrame = (n: number) => Buffer.concat([Buffer.from([255, 216, 255, 254, 0, 3, n]), Buffer.from(jpeg, 'base64').subarray(2)]).toString('base64');
  const extra = [1, 2].map(n => ({ ...attachment, name: `extra-${n}.mp4`, path: join(project, `extra-${n}.mp4`), frames: [{ ...attachment.frames[0], dataBase64: anotherFrame(n) }] }));
  await send('两个附件', extra);
  const branchTurn = store.listTurns(conversation.id).at(-1)!.id;
  switchTo('custom:local/frames');
  const multiple = await send('多附件历史');
  checkFrames(multiple, [jpeg, anotherFrame(1), anotherFrame(2)]);
  const message = JSON.parse(multiple).find((m: { content: unknown }) => Array.isArray(m.content) && m.content.some(p => p.text?.includes('extra-1.mp4')));
  assert.match(message.content[0].text, /extra-1\.mp4/);
  assert.equal(message.content[1].image_url.url.split(',')[1], anotherFrame(1));
  assert.match(message.content[2].text, /extra-2\.mp4/);
  assert.equal(message.content[3].image_url.url.split(',')[1], anotherFrame(2));
  await engine.messageAction!(conversation.id, { mode: 'retract', turnId: branchTurn });
  const retracted = await send('撤回后继续');
  checkFrames(retracted, [jpeg]);
  assert.doesNotMatch(retracted, /extra-[12]\.mp4/);
  switchTo(modelId);
  const replay = turnEnd();
  await engine.messageAction!(conversation.id, { mode: 'edit', turnId: store.listTurns(conversation.id)[0].id, text: 'inspect again' });
  assert.equal(await replay, 'done');
  checkOriginal(JSON.stringify(requests.at(-1)?.messages));
  await assert.rejects(engine.send(conversation.id, { text: 'oversized', attachments: [{ ...attachment, original: { ...original, dataBase64: 'A'.repeat(MAX_VIDEO_BASE64 + 4) } }] }), /1.5 MiB/);
  const largeFallback = await send('large clip', [{ ...attachment, sizeBytes: 1572865, original: undefined }]);
  const largeMessage = JSON.parse(largeFallback).find((m: { content: unknown }) => JSON.stringify(m.content).includes('large clip') && Array.isArray(m.content));
  assert.ok(largeMessage.content.some((p: { type: string }) => p.type === 'image_url'));
  assert.ok(!largeMessage.content.some((p: { type: string }) => p.type === 'video_url'));
  engine.updateConversation(conversation.id, { modelId: 'custom:local/frames' });
  const fallback = await send('frames', [attachment]);
  assert.doesNotMatch(fallback, /video_url/);
  assert.match(fallback, /data:image\/jpeg;base64,/);
  await models.saveProvider({ ...provider, nativeVideo: false });
  engine.updateConversation(conversation.id, { modelId });
  assert.doesNotMatch(await send('opt out', [attachment]), /video_url/);
  assert.match(await send('path', [{ ...attachment, frames: [] }]), /未内联/);
});
