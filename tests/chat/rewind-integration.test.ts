/** Verify the authorized operator route and real engine branch commit with an inert model catalog. */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { createCheckpoints } from '../../src/chat/checkpoints.ts';
import { createChatEngine } from '../../src/chat/engine.ts';
import { defaultSettings, openChatStore, createEventBus } from '../../src/chat/store.ts';
import type { ModelCatalog, Turn } from '../../src/chat/types.ts';
import { startWorkbench } from '../../src/workbench/server.ts';
import { localChromium } from '../../src/workbench/preview-chromium.ts';
import { findPlaywrightRoot } from '../../src/platform.ts';
import { tmpRoot } from '../helpers/platform.ts';

test('preview requires normal operator authorization and messageAction commits neither side on conflict', async t => {
  const root = mkdtempSync(join(tmpRoot, 'rewind-http-')), runtime = join(root, 'runtime'), project = join(root, 'project');
  mkdirSync(project);
  const store = openChatStore(runtime), bus = createEventBus(), settings = defaultSettings();
  const noModel = (): never => { throw new Error('this operation must not call a model'); };
  const models: ModelCatalog = { list: () => [], get: () => null, refresh: async () => [], pick: noModel, register: noModel,
    listProviders: () => [], saveProvider: noModel, deleteProvider: noModel, testProvider: noModel, start() {}, stop() {} };
  const engine = createChatEngine({ runtime, store, bus, models, settings: () => settings, extensions: [] });
  const server = await startWorkbench({ list: () => ({ tasks: [] }), inspect: () => null, create: () => ({}), act: () => ({}) },
    { port: 0, chat: { engine, bus, models, settings: { get: () => settings, update: () => settings },
      memory: { read: () => ({ memory: '', user: '', revision: '' }), write: () => ({ memory: '', user: '', revision: '' }) },
      skills: { list: () => [] } } });
  t.after(async () => { await server.close(); await engine.close(); store.db.close(); rmSync(root, { recursive: true, force: true }); });
  const conversation = engine.createConversation({ project });
  const id = conversation.id, stamp = '2026-11-01T12:00:00Z';
  const turn: Turn = { id: 'turn', conversationId: id, userText: 'original', attachments: [], blocks: [], modelId: null,
    startedAt: stamp, endedAt: stamp, access: 'edit', status: 'done', usage: null, undone: false, piLeafBefore: null };
  store.saveTurn(turn);
  const cp = createCheckpoints(runtime).forTurn(id, turn.id), first = join(project, 'first'), changed = join(project, 'shell');
  writeFileSync(first, 'old'); cp.record(first); writeFileSync(first, 'new'); cp.finalize(first);
  cp.recordOriginal(changed, null); writeFileSync(changed, 'shell'); cp.finalize(changed);
  const url = new URL(server.url), token = new URLSearchParams(url.hash.slice(1)).get('key')!;
  const headers = { authorization: `Bearer ${token}`, origin: url.origin, 'content-type': 'application/json' };
  const path = `${url.origin}/api/chat/conversations/${id}/rewind`;
  const request = (subpath: string, body: unknown, requestHeaders: Record<string, string> = headers) =>
    fetch(path + subpath, { method: 'POST', headers: requestHeaders, body: JSON.stringify(body) });
  for (const invalid of [{ ...headers, authorization: '' }, { ...headers, origin: 'https://foreign.invalid' }]) {
    const unauthorized = await request('/preview', { turnId: turn.id }, invalid);
    assert.ok([401, 403].includes(unauthorized.status));
  }
  assert.equal((await request('/preview', { turnId: turn.id, path: first })).status, 400);
  const response = await request('/preview', { turnId: turn.id });
  assert.equal(response.status, 200, await response.clone().text());
  const view = await response.json();
  assert.deepEqual(view.files.map((file: { path: string }) => file.path), [first, changed]);
  assert.ok(view.revision);
  writeFileSync(changed, 'preserve human edit');
  const input = { mode: 'retract', turnId: turn.id, revertFiles: true, revision: view.revision };
  const conflict = await request('', input);
  assert.equal(conflict.status, 409, await conflict.clone().text());
  assert.match((await conflict.json()).error, /冲突/);
  assert.deepEqual(store.listTurns(id).map(item => item.id), [turn.id]);
  assert.equal(store.getState(`chat:branch:${id}`), null);
  assert.equal(readFileSync(first, 'utf8'), 'new');
  if (process.env.HARNESS_REWIND_BROWSER === '1') {
    const tools = findPlaywrightRoot();
    assert.ok(tools);
    const { chromium } = await import(pathToFileURL(join(tools, 'playwright/node_modules/playwright/index.mjs')).href);
    const browser = await chromium.launch({ executablePath: localChromium() });
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(5000);
      await page.route('**/*', (route: { request(): { url(): string }; abort(): unknown; continue(): unknown }) =>
        new URL(route.request().url()).origin === url.origin ? route.continue() : route.abort());
      await page.goto(server.url);
      await page.evaluate(`(async () => {
        await window.H.actions.open(${JSON.stringify(id)});
        void window.H.actions.messageAction(window.H.state.turns[0], 'retract');
      })()`);
      const dialog = page.getByRole('dialog', { name: '撤回' });
      await dialog.getByText(`命令 · ${changed}`, { exact: true }).waitFor();
      await dialog.getByText('以下冲突会阻止整次文件还原', { exact: true }).waitFor();
      await dialog.getByRole('button', { name: '撤回', exact: true }).click();
      assert.equal(readFileSync(first, 'utf8'), 'new');
      assert.equal(readFileSync(changed, 'utf8'), 'preserve human edit');
      assert.equal(store.listTurns(id).length, 1);
      t.diagnostic('Chromium rendered the captured shell path and blocked the conflicting action');
    } finally { await browser.close(); }
  }
  writeFileSync(changed, 'shell');
  assert.equal((await request('', input)).status, 200);
  assert.deepEqual(store.listTurns(id), []);
  assert.deepEqual(store.getState(`chat:branch:${id}`), { leaf: null });
  assert.equal(readFileSync(first, 'utf8'), 'old');
  assert.equal(existsSync(changed), false);
});
