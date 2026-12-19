/** Exercise the workbench's real HTTP query gate before the chat insights dispatcher. */
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import type { ChatHttpContext } from '../../src/chat/http.ts';
import { startWorkbench } from '../../src/workbench/server.ts';

const usage = '/api/chat/insights/usage-center';

test('settings routes on the loopback workbench', async t => {
  let reads = 0;
  const chat = {
    bus: { since: () => [] },
    insights: { sections: {
      'usage-center': { get(query: URLSearchParams) {
        reads++;
        return { filters: [...query] };
      } },
      health: { get: () => ({ ready: true }) },
    } },
  } as unknown as ChatHttpContext;
  const server = await startWorkbench({
    list: () => [], inspect: () => null, create: () => null, act: () => null,
  }, { port: 0, chat });
  t.after(server.close);
  const { origin, hash } = new URL(server.url);
  const auth = { origin, authorization: 'Bearer ' + hash.slice(5) };

  /** Send the literal request target, including empty query items and malformed escapes. */
  function send(path: string, method = 'GET', headers: Record<string, string> = auth) {
    return new Promise<{ status: number; body: string; type?: string }>((resolve, reject) => {
      const req = request(origin, { path, method, headers: { 'content-type': 'application/json', ...headers } }, res => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { body += chunk; });
        res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode!, body, type: res.headers['content-type'] }));
      });
      req.on('error', reject);
      req.end(method === 'POST' ? '{}' : undefined);
    });
  }

  /** Distinguish rejected targets from auth failures, redirects, backend calls and crashes. */
  async function rejected(path: string, method = 'GET') {
    const before = reads;
    const { status } = await send(path, method);
    const label = method + ' ' + path.slice(0, 100) + ' (' + path.length + ' chars)';
    assert.ok([400, 404, 405].includes(status), label + ' returned ' + status);
    assert.equal(reads, before, label);
  }

  /** Check what reached the service, including decoded characters and optional filters. */
  async function accepted(query: string, filters: string[][]) {
    const before = reads;
    const response = await send(usage + query);
    assert.equal(response.status, 200, query.slice(0, 100));
    assert.deepEqual(JSON.parse(response.body), { filters });
    assert.equal(reads, before + 1);
  }

  await t.test('the public homepage and exact legacy GET serve identical HTML', async () => {
    const home = await send('/', 'GET', {});
    assert.equal(home.status, 200);
    assert.match(home.type ?? '', /^text\/html\b/i);
    assert.match(home.body, /<html\b/i);
    const legacy = await send('/?view=legacy', 'GET', {});
    assert.equal(legacy.status, 200);
    assert.equal(legacy.type, home.type);
    assert.equal(legacy.body, home.body);
  });

  await t.test('legacy is restricted to the exact homepage GET', async () => {
    for (const path of [
      '/?view=legacy&view=legacy', '/?view=legacy&days=7', '/?view=other', '/?view=',
      '/?view=%6cegacy', '/?view=legacy&', '/?days=371', '/index.html?view=legacy',
    ]) await rejected(path);
    for (const method of ['HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']) await rejected('/?view=legacy', method);
  });

  await t.test('usage GET accepts no filters, all supported windows and optional encoded filters', async () => {
    await accepted('', []);
    for (const days of ['371', '7', '30', '90']) await accepted('?days=' + days, [['days', days]]);
    await accepted('?agent=' + encodeURIComponent('中文助手'), [['agent', '中文助手']]);
    await accepted('?channel=A%2BB', [['channel', 'A+B']]);
    await accepted('?model=vendor%2Fmodel', [['model', 'vendor/model']]);
    const filters = [['model', '本地/模型'], ['channel', '群组 A&B'], ['days', '30'], ['agent', '助手+甲']];
    await accepted('?' + new URLSearchParams(filters), filters);
  });

  await t.test('usage GET limits decoded values to 512 and the encoded query to 4096', async () => {
    const value = 'x'.repeat(512);
    await accepted('?model=' + value, [['model', value]]);
    for (const key of ['channel', 'agent', 'model']) await rejected(usage + '?' + key + '=' + value + 'x');
    // Each Chinese character occupies nine encoded characters, but only one when decoded.
    const text = '中'.repeat(454) + 'abcd';
    const query = 'model=' + encodeURIComponent(text);
    assert.equal(query.length, 4096);
    await accepted('?' + query, [['model', text]]);
    await rejected(usage + '?' + query + 'e');
  });

  await t.test('invalid windows, repeats, blanks, unknown keys and empty fields never reach usage', async () => {
    for (const query of [
      'days=0', 'days=8', 'days=370', 'days=372', 'days=07', 'days=7.0', 'days=7&days=30',
      'channel=a&channel=a', 'agent=a&agent=b', 'model=a&days=7&model=b',
      'days=', 'channel=', 'agent=', 'model=', 'agent=+', 'channel=%20', 'model=%E3%80%80',
      '', '&days=7', 'days=7&', 'agent=a&&model=b', 'model', '=x', 'days=7&extra=1', 'view=legacy',
    ]) await rejected(usage + '?' + query);
  });

  await t.test('malformed escapes, invalid UTF-8 and embedded control characters are rejected', async () => {
    for (const value of ['%', '%2', '%GG', '%E4%B8', '%FF', '%00', '%0A', '%0D', '%1F', '%7F', '%C2%85']) {
      // A hex digit after a truncated escape such as %2 would turn it into a valid byte.
      await rejected(usage + '?channel=a' + value + 'z');
    }
  });

  await t.test('usage filters preserve the bearer and same-origin checks', async () => {
    const before = reads;
    for (const path of [usage, usage + '?days=371&agent=local']) {
      assert.equal((await send(path, 'GET', { origin })).status, 401);
      assert.equal((await send(path, 'GET', { origin, authorization: 'Bearer invalid' })).status, 401);
      assert.equal((await send(path, 'GET', { ...auth, origin: 'https://foreign.invalid' })).status, 403);
    }
    assert.equal(reads, before);
  });

  await t.test('usage filters do not apply to writes, static assets or other insights sections', async () => {
    for (const method of ['HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']) await rejected(usage + '?days=7', method);
    const health = '/api/chat/insights/health';
    assert.equal((await send(health)).status, 200);
    await rejected(health + '?days=371');
    await rejected('/index.html?channel=chat');
    await rejected(usage + '/?days=30');
  });
});
