/* Isolated Chromium profile and loopback-only HTTP host for the production workbench assets. */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { listenLoopback } from '../../src/workbench/server.ts';

export const modelId = 'auto/deepseek-v4.1-flash';
const assets = process.env.HARNESS_ALIGNMENT_WORKBENCH || fileURLToPath(new URL('../../workbench/', import.meta.url));
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };

/** Serve the real frontend and record JSON requests without starting any model, tool or project services. */
export async function workbench(t, { turns = [], respond, legacy = false } = {}) {
  const env = process.env;
  const tmp = realpathSync(env.HARNESS_TEST_TMP);
  const root = realpathSync(env.HARNESS_DATA_ROOT);
  for (const key of ['TEMP', 'TMP', 'TMPDIR']) assert.equal(realpathSync(env[key]), tmp);
  // Keep Windows on its designated drive. Linux CI uses only the canonical,
  // per-job scratch folder, never a checkout or the runner's login profile.
  if (process.platform === 'linux' && env.GITHUB_ACTIONS === 'true') {
    assert.equal(root, resolve(realpathSync(env.RUNNER_TEMP), 'data'));
    assert.equal(tmp, resolve(root, 'tmp'));
  } else {
    assert.match(tmp, /^E:[\\/]/i);
    assert.match(root, /^E:[\\/]/i);
    assert.equal(tmp.toLowerCase(), resolve(root, 'tmp').toLowerCase());
  }
  assert.equal(env.HARNESS_PROTECT_SYSTEM_DRIVE, '1');
  assert.ok(env.HARNESS_LOCAL_UI_CHROMIUM && env.HARNESS_PLAYWRIGHT_ROOT);
  const stage = mkdtempSync(join(tmp, 'alignment-ui-'));
  const requests = [], errors = [];
  let stream;
  const conversations = ['alpha', 'beta'].map(id => ({
    id, title: '会话 ' + id, project: join(stage, id), mode: 'build', origin: 'user', modelId,
    updatedAt: '2026-12-11T00:00:00.000Z',
  }));
  const projects = conversations.map(c => ({ id: c.id, name: c.id, path: c.project }));
  const bootstrap = {
    settings: { defaultModelId: modelId, features: { clarifyButtons: false } },
    conversations, projects, models: [{ id: modelId, label: '本地测试目录', vision: true }],
  };

  /** Keep the event stream open and scope fallback replies to ordinary startup traffic. */
  async function serve(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;
    if (!path.startsWith('/api/')) {
      const file = path === '/' ? '/index.html' : path;
      const type = mime[extname(file)];
      if (!type || !/^\/(?:vendor\/|assets\/)?[\w.-]+$/.test(file)) return res.writeHead(404).end();
      const bytes = readFileSync(join(assets, file));
      return res.writeHead(200, { 'Content-Type': type, 'Content-Security-Policy': "connect-src 'self'" }).end(bytes);
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
    const request = { method: req.method, path, query: url.search, body };
    requests.push(request);
    if (path === '/api/chat/events') {
      stream = res;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      return res.write(': ready\n\n');
    }
    const conv = conversations.find(c => path === '/api/chat/conversations/' + c.id);
    let data = await respond?.(request);
    if (data === undefined) {
      if (path === '/api/chat/bootstrap') data = bootstrap;
      else if (conv) data = { conversation: conv, turns: conv.id === 'alpha' ? turns : [] };
      else if (path.endsWith('/send')) data = { turnId: turns[0]?.id || 'sent' };
      else if (path.endsWith('/ledger')) data = { items: [] };
      else if (path.endsWith('/route-preview')) data = { selected: [] };
      else return res.writeHead(404).end('{}');
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
  }

  const server = createServer((req, res) => serve(req, res).catch(error => {
    errors.push(error.message);
    res.writeHead(500).end('{}');
  }));
  let context;
  t.after(async () => {
    try { await context?.close(); }
    finally {
      if (server.listening) {
        server.closeAllConnections();
        server.close();
      }
      rmSync(stage, { recursive: true, force: true, maxRetries: 5 });
    }
    assert.deepEqual(errors, []);
  });
  await listenLoopback(server);
  const origin = 'http://127.0.0.1:' + server.address().port;
  const { chromium } = await import(pathToFileURL(join(env.HARNESS_PLAYWRIGHT_ROOT, 'playwright/node_modules/playwright/index.mjs')));
  context = await chromium.launchPersistentContext(join(stage, 'profile'), {
    executablePath: env.HARNESS_LOCAL_UI_CHROMIUM, downloadsPath: join(stage, 'downloads'),
    viewport: { width: 1440, height: 960 }, serviceWorkers: 'block', timeout: 8000,
    env: { ...env, USERPROFILE: stage, HOME: stage, APPDATA: join(stage, 'roaming'), LOCALAPPDATA: join(stage, 'local') },
    args: ['--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      '--disk-cache-dir=' + join(stage, 'cache')],
  });
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    errors.push('Blocked non-local request');
    return route.abort();
  });
  const page = context.pages()[0];
  page.setDefaultTimeout(4000);
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => localStorage.setItem('zh.v2.current', 'alpha'));
  await page.goto(origin + (legacy ? '/?view=legacy' : '/') + '#key=local-ui');
  await page.locator('#conn.open').waitFor({ state: 'attached' });
  await page.locator('.conv[data-id="alpha"][aria-current="page"]').waitFor();
  await page.locator('#chat .loading').waitFor({ state: 'detached' });
  const input = page.getByRole('textbox', { name: '消息输入', exact: true });
  await input.waitFor();
  return { page, input, requests, emit: event => stream.write('data: ' + JSON.stringify(event) + '\n\n'),
    disconnect: () => stream.end(), sends: () => requests.filter(r => r.path.endsWith('/send')),
    dragFile: join(assets, 'assets', 'favicon-32.png') };
}
