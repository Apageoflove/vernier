/** Exercise the shipped workbench and native dialogs with an entirely intercepted, offline Chromium fixture. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { test } from 'node:test';
import { browserRuntime } from '../helpers/browser-runtime.ts';
import { defaultSettings } from '../../src/chat/store.ts';
import type { Attachment, Turn } from '../../src/chat/types.ts';

/** Only the intercepted Playwright route operations used by this offline fixture. */
type FixtureRoute = {
  request(): { url(): string; postDataJSON(): unknown };
  abort(): Promise<void>;
  fulfill(options: { body?: string | Buffer; contentType?: string; json?: object; status?: number }): Promise<void>;
};

type OpenOptions = { modelId: string; image: boolean; choose: boolean };
type FixtureImage = Pick<Extract<Attachment, { kind: 'image' }>, 'kind' | 'name' | 'dataBase64' | 'path'>;
type FixtureTurn = Pick<Turn, 'id' | 'conversationId' | 'modelId' | 'status' | 'access'> & {
  messages: { attachments: FixtureImage[] }[];
};
type RelayWindow = typeof window & {
  H: {
    state: { version: string; turns: FixtureTurn[]; currentId: string | null };
    actions: { continueTurn(turn: FixtureTurn, choose: boolean): Promise<void> };
  };
};

const root = join(import.meta.dirname, '../../workbench');
const chain = ['local/start', 'local/next', 'local/absent', 'local/last'];
const rows = ['local/other', 'local/last', 'local/start', 'local/next'].map(id => ({ id, label: id, toolCall: true }));
const mime: Record<string, string> = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.svg': 'image/svg+xml' };

test('个人顺序只展示后继，图片与高风险另行提醒；未配置时沿用原选择器', async t => {
  const { chromium, executablePath } = await browserRuntime();
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1040, height: 760 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(3200);
  const errors: string[] = [], posted: unknown[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  let managed = true;
  const settings = defaultSettings();
  settings.engine.fallbackModelId = 'local/other';
  // Serve files in memory without a server. There is no route.continue() or real HTTP request.
  await page.route('**/*', async (route: FixtureRoute) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.hostname !== '127.0.0.1') return route.abort();
    const path = url.pathname;
    if (path === '/api/chat/bootstrap') return route.fulfill({ json: { settings, models: rows, version: 'fixture',
      conversations: [], relayOrder: managed ? chain : undefined } });
    if (path.endsWith('/continue')) posted.push(request.postDataJSON());
    if (path.startsWith('/api/')) return route.fulfill({ json: {} });
    const name = path === '/' ? 'index.html' : path.slice(1);
    if (!/^[\w./-]+$/.test(name) || name.includes('..')) return route.abort();
    try { return route.fulfill({ body: await readFile(join(root, name)), contentType: mime[extname(name)] ?? 'application/octet-stream' }); }
    catch { return route.fulfill({ status: 404 }); }
  });
  await page.goto('http://127.0.0.1:40210/#key=fixture');
  const open = async (modelId: string, image = false, choose = true) => {
    await page.waitForFunction(() => (window as RelayWindow).H?.state.version === 'fixture');
    await page.evaluate(({ modelId, image, choose }: OpenOptions) => {
      const H = (window as RelayWindow).H;
      const turn: FixtureTurn = { id: 't', conversationId: 'c', modelId, status: 'incomplete', access: image ? 'edit' : 'read',
        messages: [{ attachments: image ? [{ kind: 'image', name: 'PRIVATE.png', dataBase64: 'SECRET-IMAGE', path: 'SECRET-PATH' }] : [] }] };
      H.state.turns = [turn];
      H.state.currentId = 'c';
      void H.actions.continueTurn(turn, choose);
    }, { modelId, image, choose });
  };
  await open('local/start', true);
  const dialog = page.getByRole('dialog');
  await dialog.waitFor();
  assert.deepEqual(await dialog.getByRole('listitem').allTextContents().then((values: string[]) => values.map(v => v.split(' ')[0])), chain.slice(1));
  const content = await dialog.innerText();
  assert.match(content, /不可用|未在目录/);
  assert.match(content, /数据范围|发送范围/);
  assert.match(content, /图片.*1|1.*图片/);
  assert.match(content, /高风险/);
  assert.match(content, /重新确认|额外确认/);
  assert.doesNotMatch(await dialog.innerHTML(), /SECRET|PRIVATE|local\/other/);
  await page.keyboard.press('Escape');
  await open('local/next');
  assert.doesNotMatch(await dialog.innerText(), /local\/start/);
  await dialog.getByRole('button', { name: '关闭' }).click();
  await open('local/last');
  assert.match(await dialog.innerText(), /没有.*后继|已是最后/);
  await page.keyboard.press('Escape');
  assert.deepEqual(posted, []);
  await open('local/next', false, false);
  await page.waitForTimeout(80);
  assert.deepEqual(posted, [{ turnId: 't' }]);
  managed = false;
  await page.reload();
  await open('local/start');
  assert.equal(await dialog.locator('select').inputValue(), 'local/other');
  await dialog.getByRole('button', { name: '继续本轮' }).click();
  await page.waitForTimeout(80);
  assert.deepEqual(posted.at(-1), { turnId: 't', modelId: 'local/other' });
  assert.deepEqual(errors, []);
});
