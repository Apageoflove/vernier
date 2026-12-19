import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { findPlaywrightRoot } from '../../src/platform.ts';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import { startWorkbench } from '../../src/workbench/server.ts';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { tmpRoot } from '../helpers/platform.ts';

const modelId = 'faux/faux-1';

async function backend(dir, marker) {
  const runtime = join(dir, 'runtime');
  const store = openChatStore(runtime);
  const bus = createEventBus();
  const settings = defaultSettings();
  const faux = fauxProvider({ provider: 'faux', api: 'faux', models: [{ id: 'faux-1' }] });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('write', { path: marker, content: 'approved' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('The marker was written.'),
  ]);
  const model = { id: modelId, label: 'Local fixture', providerId: 'faux', source: 'custom', toolCall: true, contextWindow: 128000 };
  const models = { list: () => [model], get: id => id === modelId ? model : null, pick: () => model,
    register: async runtime => { runtime.registerNativeProvider(faux.provider); return runtime.getModel('faux', 'faux-1'); } };
  const engine = createChatEngine({ runtime, store, bus, models, settings: () => settings });
  const conversation = engine.listConversations()[0] ?? engine.createConversation({ project: join(dir, 'project'), permission: 'ask', modelId });
  const board = await startWorkbench({}, { port: 0, chat: { engine, bus, models, settings: { get: () => settings }, skills: { list: async () => [] } } });
  bus.subscribe(event => {
    if (event.type === 'block' && event.block.kind === 'approval' && event.block.decision === 'pending') {
      process.send({ approvalId: event.block.approvalId });
    }
  });
  process.send({ url: board.url, id: conversation.id });
}

if (process.argv[2] === '--fixture') {
  await backend(process.argv[3], process.argv[4]);
} else test('hard restart while awaiting write approval expires the request and permits a fresh turn', { timeout: 75000 }, async t => {
  const dir = mkdtempSync(join(tmpRoot, 'approval-restart-'));
  const project = join(dir, 'project');
  mkdirSync(project);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const oldFile = join(project, 'held.txt');
  const freshFile = join(project, 'fresh.txt');
  const changes = new Set();
  const watcher = watch(project, (_, name) => changes.add(name));
  let child;
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    assert.ok(child.kill('SIGKILL'));
    await exited;
  }
  async function launch(marker) {
    child = fork(new URL(import.meta.url), ['--fixture', dir, marker], { execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const [ready] = await once(child, 'message', { signal: t.signal });
    const url = new URL(ready.url);
    const headers = { authorization: `Bearer ${new URLSearchParams(url.hash.slice(1)).get('key')}`, origin: url.origin, 'content-type': 'application/json' };
    const request = (path, body) => fetch(url.origin + path, { headers, method: body ? 'POST' : 'GET', body: body && JSON.stringify(body) });
    const conversation = '/api/chat/conversations/' + ready.id;
    return { url: ready.url, id: ready.id, state: async () => (await request(conversation)).json(),
      send: async () => {
        const pending = once(child, 'message', { signal: t.signal });
        assert.equal((await request(conversation + '/send', { text: 'Write the test marker' })).status, 200);
        return (await pending)[0].approvalId;
      },
      decide: (id, decision) => request('/api/chat/approvals/' + id, { decision }) };
  }
  try {
    const original = await launch('held.txt');
    const oldId = await original.send();
    assert.equal((await original.state()).conversation.lastStatus, 'awaiting-approval');
    assert.equal(existsSync(oldFile), false);
    await stop();
    assert.equal(existsSync(oldFile), false);
    const reopened = await launch('fresh.txt');
    assert.equal(reopened.id, original.id);
    const recovered = await reopened.state();
    assert.equal(recovered.conversation.lastStatus, 'idle');
    const [old] = recovered.turns;
    assert.equal(old.status, 'aborted');
    assert.ok(old.blocks.some(b => b.kind === 'notice' && b.id === 'notice:recovered'));
    assert.equal(old.blocks.find(b => b.approvalId === oldId)?.decision, 'interrupted');
    assert.equal(existsSync(oldFile), false);
    if (process.env.HARNESS_LOCAL_UI_CHROMIUM) {
      const { chromium } = await import(pathToFileURL(join(findPlaywrightRoot(), 'playwright/node_modules/playwright/index.mjs')));
      const browser = await chromium.launch({ executablePath: process.env.HARNESS_LOCAL_UI_CHROMIUM, headless: false });
      try {
        const page = await browser.newPage();
        await page.goto(reopened.url);
        await page.waitForFunction(id => window.H?.state.convs.has(id), reopened.id);
        await page.evaluate(id => H.actions.open(id), reopened.id);
        const card = page.locator('.approval');
        await card.getByText('运行已中断，审批已失效', { exact: true }).waitFor();
        assert.equal(await card.getByRole('button').count(), 0);
        t.diagnostic('Workbench displayed interrupted approval with zero decision buttons');
      } finally { await browser.close(); }
    }
    const freshId = await reopened.send();
    assert.notEqual(freshId, oldId);
    for (const decision of ['allow', 'allow_always', 'deny']) {
      const stale = await reopened.decide(oldId, decision);
      assert.equal(stale.status, 409);
      assert.match(await stale.text(), /审批不存在或已处理/);
    }
    assert.equal((await reopened.state()).conversation.lastStatus, 'awaiting-approval');
    assert.equal(existsSync(oldFile), false);
    assert.equal(existsSync(freshFile), false);
    assert.equal((await reopened.decide(freshId, 'allow')).status, 200);
    let latest;
    for (let i = 0; i < 100; i++) {
      latest = await reopened.state();
      if (latest.conversation.lastStatus === 'idle') break;
      await delay(50);
    }
    assert.deepEqual(latest.turns.map(t => t.status), ['aborted', 'done'], JSON.stringify(latest.turns[1]?.blocks));
    assert.equal(readFileSync(freshFile, 'utf8'), 'approved');
    assert.equal(existsSync(oldFile), false);
    assert.ok(changes.has('fresh.txt'));
    assert.equal(changes.has('held.txt'), false);
  } finally { watcher.close(); await stop(); }
});