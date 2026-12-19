import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { fauxAssistantMessage, fauxProvider } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createModelCatalog } from '../../src/chat/models.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import { createWorktrees } from '../../src/chat/worktrees.ts';
import { findGit, samePath } from '../../src/platform.ts';
import { requirePlaywrightRoot } from './playwright-root.mjs';
import { localChromium } from '../../src/workbench/preview-chromium.ts';
import { startWorkbench } from '../../src/workbench/server.ts';

async function within(promise, label) {
  let timer;
  const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(Error(`Timed out waiting for ${label}`)), 5_000); });
  try { return await Promise.race([promise, deadline]); }
  finally { clearTimeout(timer); }
}

/** Scratch parent for fixtures: the configured data root, else the test temp directory (never the user's real data root). */
const scratchParent = () => process.env.HARNESS_DATA_ROOT ?? process.env.HARNESS_TEST_TMP ?? tmpdir();

/** Point HARNESS_DATA_ROOT at the fixture root for this test and restore the exact previous state afterwards. */
function isolateDataRoot(root) {
  const previous = process.env.HARNESS_DATA_ROOT;
  process.env.HARNESS_DATA_ROOT = root;
  return () => {
    if (previous === undefined) delete process.env.HARNESS_DATA_ROOT;
    else process.env.HARNESS_DATA_ROOT = previous;
  };
}

test('Workbench restores a running turn, resyncs an SSE gap, and can stop then send again', { timeout: 45_000 }, async t => {
  const root = mkdtempSync(join(scratchParent(), 'browser-recovery-'));
  t.after(isolateDataRoot(root));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const project = join(root, 'project');
  const runtime = join(root, 'runtime');
  mkdirSync(project);
  const oldGitCount = process.env.GIT_CONFIG_COUNT;
  const gitIndex = Number(oldGitCount || 0);
  process.env.GIT_CONFIG_COUNT = String(gitIndex + 1);
  process.env[`GIT_CONFIG_KEY_${gitIndex}`] = 'safe.directory';
  process.env[`GIT_CONFIG_VALUE_${gitIndex}`] = root.replaceAll('\\', '/') + '/*';
  t.after(() => {
    delete process.env[`GIT_CONFIG_KEY_${gitIndex}`];
    delete process.env[`GIT_CONFIG_VALUE_${gitIndex}`];
    if (oldGitCount === undefined) delete process.env.GIT_CONFIG_COUNT;
    else process.env.GIT_CONFIG_COUNT = oldGitCount;
  });
  const git = (cwd, args, input) => execFileSync(findGit(), args, { cwd, input, encoding: 'utf8' }).trim();
  git(project, ['init', '-q', '-b', 'main']);
  git(project, ['fast-import', '--quiet'], 'commit refs/heads/main\ncommitter Fixture <fixture@example.invalid> 1000000000 +0000\ndata 4\nbase\nM 100644 inline item.txt\ndata 5\nbase\n\ndone\n');
  git(project, ['restore', '--source=HEAD', '--staged', '--worktree', '.']);
  const faux = fauxProvider({ provider: 'faux', api: 'faux', models: [{ id: 'm', input: ['text'] }] });
  const model = { id: 'faux/m', label: 'Synthetic', providerId: 'faux', source: 'custom', contextWindow: 128000, maxOutputTokens: 4096 };
  const models = {
    list: () => [model], pick: () => model, get: id => id === model.id ? model : null, listProviders: () => [],
    register: async registry => {
      registry.registerNativeProvider(faux.provider);
      return registry.getModel('faux', 'm');
    },
  };
  const settings = { get: defaultSettings };
  const store = openChatStore(runtime);
  const bus = createEventBus({ capacity: 4 });
  const terminalEvents = [];
  const stopped = Promise.withResolvers();
  bus.subscribe(event => {
    if (event.type !== 'turn') return;
    if (event.turn.status === 'done') terminalEvents.push(event.turn.id);
    if (event.turn.status === 'aborted') stopped.resolve(event.turn.id);
  });
  const engine = createChatEngine({ runtime, store, bus, models, settings: settings.get });
  const worktrees = createWorktrees(store.db, engine, runtime, () => settings.get().protectedRoots);
  const answer = Promise.withResolvers();
  const firstStarted = Promise.withResolvers();
  const stopping = Promise.withResolvers();
  faux.setResponses([
    async () => {
      firstStarted.resolve();
      await answer.promise;
      return fauxAssistantMessage('Recovered fixture reply');
    },
    async (_context, { signal }) => {
      if (!signal.aborted) {
        await new Promise(resolve => {
          signal.addEventListener('abort', resolve, { once: true });
          stopping.resolve();
        });
      }
      return fauxAssistantMessage('', { stopReason: 'aborted', errorMessage: 'aborted' });
    },
    fauxAssistantMessage('Reply after stopping'),
  ]);

  let board, context;
  const retry = Promise.withResolvers();
  try {
    board = await startWorkbench({}, { port: 0, chat: { engine, bus, models, settings, worktrees, skills: { list: () => [] } } });
    const origin = new URL(board.url).origin;
    const { chromium } = await import(pathToFileURL(join(requirePlaywrightRoot(), 'playwright/node_modules/playwright/index.mjs')));
    context = await chromium.launchPersistentContext(join(root, 'profile'), {
      executablePath: localChromium(), serviceWorkers: 'block',
    });
    context.setDefaultTimeout(5_000);
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    // Keep HTTP and SSE real while giving the test control over a single interrupted connection.
    await context.addInitScript(() => {
      const fetchReal = window.fetch.bind(window);
      window.sseReceived = [];
      window.addEventListener('harness:event', ({ detail }) => window.sseReceived.push(detail.seq));
      window.fetch = (url, options) => {
        if (url !== '/api/chat/events') return fetchReal(url, options);
        const connection = new AbortController();
        window.disconnectFixtureSse = () => connection.abort();
        return fetchReal(url, { ...options, signal: AbortSignal.any([options.signal, connection.signal]) });
      };
    });
    const send = async (page, text) => {
      await page.locator('#input').fill(text);
      await page.locator('#btn-send').click();
    };
    const openPage = async () => {
      const page = await context.newPage();
      await page.goto(board.url);
      await page.locator('#conn.open').waitFor();
      return page;
    };
    const first = await openPage();
    assert.equal(await first.evaluate(() => localStorage.getItem('zh.worktreeDefault')), null);
    await first.evaluate(path => H.actions.newChat(path), project);
    await send(first, 'Start recovery fixture');
    await first.locator('#btn-stop').waitFor();
    await within(firstStarted.promise, 'first provider call');
    const id = await first.evaluate(() => H.state.currentId);
    const { workspaces } = await worktrees.list();
    assert.equal(workspaces.length, 1);
    const [workspace] = workspaces;
    assert.equal(workspace.conversationId, id);
    assert.ok(samePath(workspace.repoRoot, project));
    assert.ok(samePath(workspace.path, store.getConversation(id).project));
    assert.equal(git(workspace.path, ['branch', '--show-current']), workspace.branch);
    assert.equal(git(project, ['status', '--porcelain']), '');
    const [firstTurn] = store.listTurns(id);
    assert.equal(firstTurn.status, 'running');
    await first.close();
    assert.ok(first.isClosed());
    assert.equal(store.getTurn(firstTurn.id).status, 'running');

    const reopened = await openPage();
    const turn = (turnId, status) => reopened.locator(`article[data-turn-id="${turnId}"].st-${status}`);
    await turn(firstTurn.id, 'running').waitFor();
    assert.equal(await reopened.evaluate(() => H.state.currentId), id);
    await reopened.locator('#btn-stop').waitFor();
    answer.resolve();
    await turn(firstTurn.id, 'done').getByText('Recovered fixture reply', { exact: true }).waitFor();
    assert.equal(await reopened.getByText('Recovered fixture reply', { exact: true }).count(), 1);
    assert.deepEqual(store.listTurns(id).map(turn => [turn.id, turn.status]), [[firstTurn.id, 'done']]);
    assert.deepEqual(terminalEvents, [firstTurn.id]);
    assert.equal(faux.state.callCount, 1);

    await send(reopened, 'Stop this fixture turn');
    await within(stopping.promise, 'second provider call');
    const secondTurn = store.listTurns(id).at(-1);
    await turn(secondTurn.id, 'running').waitFor();
    const retrySince = Promise.withResolvers();
    await reopened.route('**/api/chat/events', async route => {
      retrySince.resolve(route.request().postDataJSON().since);
      await retry.promise;
      await route.continue();
    });
    await reopened.evaluate(() => window.disconnectFixtureSse());
    const since = await within(retrySince.promise, 'SSE reconnect');
    assert.ok(since > 0);
    await reopened.locator('#btn-stop').click();
    assert.equal(await within(stopped.promise, 'aborted turn event'), secondTurn.id);
    assert.equal(store.getTurn(secondTurn.id).status, 'aborted');
    // Evict the abort event, so the page has to recover it from the conversation snapshot.
    for (let i = 0; i < 5; i++) engine.updateConversation(id, { title: `Gap fixture ${i}` });
    const replay = bus.since(since);
    assert.equal(replay.length, 4);
    assert.ok(replay[0].seq > since + 1);
    const replayedTurns = replay.filter(event => event.type === 'turn');
    assert.ok(replayedTurns.every(event => event.turn.id !== secondTurn.id));
    assert.equal(await turn(secondTurn.id, 'running').count(), 1);
    retry.resolve();
    await turn(secondTurn.id, 'aborted').waitFor();
    assert.equal(await reopened.evaluate(cursor => window.sseReceived.find(seq => seq > cursor), since), replay[0].seq);
    await reopened.locator('#btn-stop').waitFor({ state: 'hidden' });

    await send(reopened, 'Send after stopping');
    await reopened.locator('article.st-done').getByText('Reply after stopping', { exact: true }).waitFor();
    const turns = store.listTurns(id);
    assert.deepEqual(turns.map(turn => turn.status), ['done', 'aborted', 'done']);
    assert.equal(new Set(turns.map(turn => turn.id)).size, 3);
    assert.equal(faux.state.callCount, 3);
  } finally {
    answer.resolve();
    retry.resolve();
    await context?.close();
    await board?.close();
    await engine.close();
    store.db.close();
  }
});

test('Workbench sends two uploaded PNGs at their reference positions on the provider HTTP wire', { timeout: 30_000 }, async () => {
  const root = mkdtempSync(join(scratchParent(), 'browser-image-wire-'));
  const restoreDataRoot = isolateDataRoot(root);
  const project = join(root, 'project');
  const runtime = join(root, 'runtime');
  mkdirSync(project);
  const received = [];
  const provider = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    received.push({ method: request.method, path: request.url, body: JSON.parse(raw) });
    const reply = { id: 'fixture', choices: [{ index: 0, delta: { content: 'Loopback image reply' }, finish_reason: 'stop' }] };
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify(reply)}\n\ndata: [DONE]\n\n`);
  });
  let store, engine, board, browser;
  try {
    await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
    const bus = createEventBus();
    const models = createModelCatalog({ runtime, bus, fetcher: async () => { throw Error('Model discovery is disabled in this fixture'); } });
    const modelId = 'custom:fixture/image-wire';
    await models.saveProvider({ id: 'fixture', template: 'custom', name: 'Fixture',
      baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, api: 'openai-completions', apiKey: 'fixture', enabled: true, headers: {},
      models: [{ id: 'image-wire', vision: true }] });
    const settings = { get: () => ({ ...defaultSettings(), defaultModelId: modelId }) };
    store = openChatStore(runtime);
    engine = createChatEngine({ runtime, store, bus, models, settings: settings.get });
    const { id } = engine.createConversation({ project, modelId, permission: 'full' });
    board = await startWorkbench({}, { port: 0, chat: { engine, bus, models, settings, skills: { list: () => [] } } });
    const { chromium } = await import(pathToFileURL(join(requirePlaywrightRoot(), 'playwright/node_modules/playwright/index.mjs')));
    browser = await chromium.launch({ executablePath: localChromium() });
    const page = await browser.newPage({ serviceWorkers: 'block' });
    page.setDefaultTimeout(5_000);
    const origin = new URL(board.url).origin;
    await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.goto(board.url);
    await page.locator('#conn.open').waitFor();
    await page.evaluate(id => H.actions.open(id), id);
    const [red, blue] = await page.evaluate(() => ['red', 'blue'].map(color => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 2;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 2, 2);
      return canvas.toDataURL('image/png').split(',')[1];
    }));
    await page.locator('#file-input').setInputFiles([[red, 'red.png'], [blue, 'blue.png']].map(([data, name]) => ({
      name, mimeType: 'image/png', buffer: Buffer.from(data, 'base64'),
    })));
    const ready = page.locator('#attachments .att-media:not(.att-processing)');
    await ready.nth(1).waitFor();
    assert.equal(await ready.count(), 2);
    const one = '@\u56fe\u72471', two = '@\u56fe\u72472';
    const text = `Begin ${two} between ${one} end`;
    await page.locator('#input').fill(text);
    const sendUrl = `${origin}/api/chat/conversations/${id}/send`;
    const [response] = await Promise.all([
      page.waitForResponse(response => response.url() === sendUrl),
      page.locator('#btn-send').click(),
    ]);
    assert.equal(response.status(), 200, await response.text());
    const { attachments } = response.request().postDataJSON();
    assert.deepEqual(attachments.map(({ reference, dataBase64 }) => [reference, dataBase64]), [[one, red], [two, blue]]);
    await page.locator('article.st-done').getByText('Loopback image reply', { exact: true }).waitFor();
    assert.equal(received.length, 1);
    const [{ method, path, body }] = received;
    assert.equal(method, 'POST');
    assert.equal(path, '/v1/chat/completions');
    assert.equal(body.model, 'image-wire');
    assert.equal(body.stream, true);
    const content = body.messages.find(message => message.role === 'user' && Array.isArray(message.content) && message.content.some(part => part.type === 'image_url')).content;
    assert.deepEqual(content.map(part => part.type), ['text', 'image_url', 'text', 'image_url', 'text']);
    assert.ok(content[0].text.endsWith(`Begin ${two}`));
    assert.equal(content[1].image_url.url, `data:image/png;base64,${blue}`);
    assert.equal(content[2].text, ` between ${one}`);
    assert.equal(content[3].image_url.url, `data:image/png;base64,${red}`);
    assert.equal(content[4].text, ' end');
    assert.doesNotMatch(JSON.stringify(body), /trutina-images:/);
    assert.deepEqual(store.listTurns(id)[0].attachments.map(attachment => attachment.reference), [one, two]);

    const { invalid, malformed } = await page.evaluate(async ({ url, image }) => {
      const post = attachment => fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${H.key()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Validation fixture', attachments: [attachment] }) });
      const invalid = await post({ ...image, url: 'blob:fixture' });
      const malformed = await post({ ...image, reference: '@invalid' });
      return {
        invalid: { status: invalid.status, error: (await invalid.json()).error },
        malformed: { status: malformed.status, turnId: (await malformed.json()).turnId },
      };
    }, { url: sendUrl, image: attachments[0] });
    assert.deepEqual(invalid, { status: 400, error: 'unexpected attachment field: url' });
    assert.equal(malformed.status, 200);
    await page.locator(`article.st-done[data-turn-id="${malformed.turnId}"]`).waitFor();
    assert.equal(store.getTurn(malformed.turnId).attachments[0].reference, undefined);
    assert.equal(received.length, 2);
  } finally {
    await browser?.close();
    await board?.close();
    await engine?.close();
    store?.db.close();
    await new Promise(resolve => provider.close(resolve));
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    restoreDataRoot();
  }
});
