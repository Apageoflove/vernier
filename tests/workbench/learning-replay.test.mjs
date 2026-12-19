/** Exercise the shipped settings scripts in offline Chromium with an in-memory authenticated host. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { localChromium } from '../../src/workbench/preview-chromium.ts';
import { requirePlaywrightRoot } from './playwright-root.mjs';

const endpoint = '/api/chat/learning/replay';
const read = name => readFileSync(new URL('../../workbench/' + name, import.meta.url), 'utf8');

/** Use a blank page with real DOM and theme. No server or external resources are needed. */
async function fixture(t) {
  const { chromium } = await import(pathToFileURL(join(requirePlaywrightRoot(), 'playwright/node_modules/playwright/index.mjs')));
  const executablePath = localChromium();
  assert.match(executablePath, /^e:[\\/]/iu);
  const browser = await chromium.launch({ executablePath, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, viewport: { width: 960, height: 760 } });
  page.setDefaultTimeout(3000);
  await page.setContent('<!doctype html><html lang="zh"><body><div id="toasts"></div></body></html>');
  await page.evaluate(() => {
    Object.defineProperty(window, 'sessionStorage', { value: { getItem: () => 'fixture' } });
    window.calls = [];
    window.answer = () => Response.json({ enabled: false, busy: false, pending: 0, message: '', proposals: [] });
    window.fetch = async (path, init) => {
      const body = JSON.parse(init.body);
      window.calls.push({ path, method: init.method, auth: init.headers.Authorization, body });
      return window.answer(body);
    };
  });
  for (const name of ['app.css', 'tokens.css', 'components.css']) await page.addStyleTag({ content: read(name) });
  for (const name of ['api.js', 'ui.js', 'workspace.js']) await page.addScriptTag({ content: read(name) });
  await page.evaluate(() => {
    H.state.settings = { learning: { review: true } };
    H.state.convs.set('a', { id: 'a', project: 'E:/work/Alpha', origin: 'user' });
    H.state.convs.set('b', { id: 'b', project: 'E:/work/Beta', origin: 'user' });
    H.state.currentId = 'a';
    const empty = { entries: [], history: 0, limit: 10, chars: 0 };
    Object.assign(H.api, {
      memory: async () => ({ memory: '', user: '', revision: '0' }),
      memoryEntries: async () => ({ targets: { user: empty, memory: empty } }),
      learningRuns: async () => ({ runs: [] }), memoryBindings: async () => ({ bots: [] }),
      ownerMemoryEntries: async () => ({ entries: [] }), memoryProposals: async () => ({ proposals: [] }),
    });
    H.composer = { focus() {} };
  });
  return page;
}

test('the authenticated replay API sends only the conversation, action and a revoke-only proposal ID', async t => {
  const page = await fixture(t);
  const calls = await page.evaluate(async () => {
    for (const action of ['view', 'enable', 'replay', 'disable', 'revoke']) {
      await H.api.learningReplay('a', action, 'proposal');
    }
    for (const args of [['', 'enable'], ['a', 'activate'], ['a', 'revoke']]) {
      try { await H.api.learningReplay(...args); } catch { continue; }
      throw Error('unrecognized replay request accepted');
    }
    return window.calls;
  });
  assert.deepEqual(calls, ['view', 'enable', 'replay', 'disable', 'revoke'].map(action => ({
    path: endpoint, method: 'POST', auth: 'Bearer fixture',
    body: { conversationId: 'a', action, ...(action === 'revoke' ? { id: 'proposal' } : {}) },
  })));
});

test('learning shows a separate opt-in, authorized retries, candidate differences and independent withdrawal', async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    const record = { enabled: false, busy: false, pending: 1, message: '', proposals: [] };
    window.answer = ({ action, id }) => {
      if (action === 'enable') record.enabled = true;
      if (action === 'disable') record.enabled = false;
      if (action === 'replay') {
        record.pending = 0;
        record.message = '已生成两条独立提案';
        const base = { version: 'release-12', status: 'proposal-only', before: false, after: true, sources: 2,
          checks: 11, regressions: 0, expiresAt: Date.UTC(2040, 4, 6), rollbackPoint: 'policy-11' };
        record.proposals = [
          { ...base, id: 'writer', key: 'splitByDeliverable', reason: 'uncovered-writer' },
          { ...base, id: 'length', key: 'resumeMissingOutput', reason: 'output-limit', regressions: 1 },
          { ...base, id: 'old', status: 'expired', expiresAt: 1, version: 'expired-1', key: 'splitByDeliverable', reason: 'uncovered-writer' },
        ];
      }
      if (action === 'revoke') record.proposals.find(p => p.id === id).status = 'revoked';
      return Response.json(record);
    };
    H.settings.open('learning');
  });
  const panel = page.locator('[data-anchor="learning-replay"]');
  const toggle = panel.getByRole('switch', { name: '采集本项目故障' });
  await toggle.waitFor();
  assert.equal(await toggle.isChecked(), false);
  assert.match(await panel.innerText(), /Alpha/);
  assert.match(await panel.innerText(), /开启后.*手动.*脱敏.*不外发/);
  const retry = panel.getByRole('button', { name: '重试已授权故障' });
  assert.ok(await retry.isDisabled());
  await toggle.click();
  await retry.click();
  await panel.getByText('已生成两条独立提案').waitFor();
  assert.ok(await retry.isDisabled());
  const rows = panel.locator('li');
  assert.equal(await rows.count(), 3);
  assert.match(await rows.nth(0).innerText(), /按交付物分工.*关闭.*开启/s);
  assert.match(await rows.nth(0).innerText(), /脱敏来源 2.*反例 11.*退化 0/s);
  assert.match(await rows.nth(0).innerText(), /release-12.*2040.*policy-11/s);
  assert.match(await rows.nth(1).innerText(), /输出达到上限.*退化 1/s);
  assert.match(await rows.nth(2).innerText(), /已失效/);
  assert.equal(await rows.nth(2).getByRole('button').count(), 0);
  assert.equal(await panel.getByRole('button', { name: /应用|批准|晋升|生效|影子/ }).count(), 0);
  await rows.nth(0).getByRole('button', { name: /撤销/ }).click();
  await rows.nth(0).getByText('已撤销').waitFor();
  assert.equal(await rows.nth(1).getByRole('button', { name: /撤销/ }).count(), 1);
  await toggle.click();
  await page.waitForFunction(() => window.calls.at(-1).body.action === 'disable');
  assert.deepEqual(await page.evaluate(() => window.calls.map(c => c.body)), [
    { conversationId: 'a', action: 'view' }, { conversationId: 'a', action: 'enable' },
    { conversationId: 'a', action: 'replay' }, { conversationId: 'a', action: 'revoke', id: 'writer' },
    { conversationId: 'a', action: 'disable' },
  ]);
});

test('switching conversations immediately removes the old controls and rejects late views and actions, including A-B-A', async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    window.delayed = [];
    window.reply = message => Response.json({ enabled: true, busy: false, pending: 1, proposals: [], message });
    window.answer = body => {
      if (body.conversationId === 'a' && !window.fresh) {
        return new Promise(resolve => window.delayed.push(message => resolve(window.reply(message))));
      }
      return window.reply(body.conversationId === 'b' ? 'B-only' : 'A-fresh');
    };
    H.settings.open('learning');
  });
  const panel = page.locator('[data-anchor="learning-replay"]');
  await page.waitForFunction(() => window.delayed.length === 1);
  await page.evaluate(() => { H.state.currentId = 'b'; });
  await panel.getByText('B-only').waitFor();
  const immediate = await page.evaluate(() => {
    window.fresh = true;
    const stale = document.querySelector('[data-anchor="learning-replay"] input');
    H.state.currentId = 'a';
    stale.click();
    window.delayed.shift()('A-stale');
    return document.querySelector('[data-anchor="learning-replay"]').textContent;
  });
  assert.doesNotMatch(immediate, /Beta|B-only/);
  await panel.getByText('A-fresh').waitFor();
  assert.doesNotMatch(await panel.innerText(), /stale|B-only/);
  await page.evaluate(() => { window.fresh = false; });
  await panel.getByRole('button', { name: '重试已授权故障' }).click();
  await page.waitForFunction(() => window.delayed.length === 1);
  await page.evaluate(() => { H.state.currentId = 'b'; });
  await panel.getByText('B-only').waitFor();
  await page.evaluate(() => { window.delayed.shift()('A-operation'); });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  assert.doesNotMatch(await panel.innerText(), /Alpha|A-operation/);
  assert.deepEqual(await page.evaluate(() => window.calls.map(c => [c.body.conversationId, c.body.action])), [
    ['a','view'], ['b','view'], ['a','view'], ['a','replay'], ['b','view'],
  ]);
  await page.evaluate(() => {
    H.state.convs.set('b', { id: 'b', project: 'E:/work/Private', origin: 'bot' });
    window.dispatchEvent(new CustomEvent('harness:event', { detail: { type: 'conversation' } }));
  });
  await panel.getByText(/打开本人的项目对话/).waitFor();
  assert.doesNotMatch(await panel.innerText(), /B-only|Private|Beta/);
  assert.equal(await page.evaluate(() => window.calls.length), 5);
});

test('no selection, missing host and authorization failures do not enable replay or break manual review', async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    H.state.currentId = null;
    H.state.selectedProject = 'E:/not-a-conversation';
    window.answer = body => body.action
      ? Response.json({ error: 'private-host-details' }, { status: window.failure })
      : Response.json({ outcome: 'nothing' });
    H.settings.open('learning');
  });
  const panel = page.locator('[data-anchor="learning-replay"]');
  await panel.getByText(/打开本人的项目对话/).waitFor();
  assert.equal(await panel.getByRole('switch').count(), 0);
  assert.deepEqual(await page.evaluate(() => window.calls), []);
  const manual = page.getByRole('button', { name: '立即回顾' });
  await manual.click();
  await page.getByText(/结果：无需保存/).waitFor();
  await page.evaluate(() => { window.failure = 404; H.state.currentId = 'a'; });
  await panel.getByText(/当前宿主/).waitFor();
  await page.evaluate(() => { window.failure = 401; });
  await panel.getByRole('button', { name: '重新读取' }).click();
  await panel.getByText(/无权/).waitFor();
  assert.doesNotMatch(await panel.innerText(), /private-host-details/);
  await manual.click();
  assert.deepEqual(await page.evaluate(() => window.calls.filter(c => c.path.endsWith('/review')).map(c => c.body)),
    [{}, { conversationId: 'a' }]);
  await page.evaluate(() => { delete H.api.learningReplay; H.state.currentId = 'b'; });
  await panel.getByText(/当前宿主/).waitFor();
  assert.equal(await panel.getByRole('switch').count(), 0);
  // Wait for both the HTTP acknowledgement and the component's asynchronous history refresh.
  await page.waitForFunction(()=>Array.from(document.querySelectorAll('button')).some(b=>b.textContent==='立即回顾'&&!b.disabled));
  assert.ok(await manual.isEnabled());
  assert.equal(await page.getByRole('switch', { name: '后台回顾' }).isChecked(), true);
});

test('busy and pending work cannot duplicate retries, controls retain keyboard focus, and long metadata is inert', async t => {
  const page = await fixture(t);
  await page.setViewportSize({ width: 390, height: 760 });
  await page.evaluate(() => {
    window.answer = ({ action }) => Response.json({ enabled: action !== 'view', busy: action === 'enable', pending: 3,
      message: '', proposals: [{ id: 'one', version: 'v'.repeat(115), key: 'splitByDeliverable', reason: 'uncovered-writer',
        sources: 2, checks: 7, regressions: 0, expiresAt: Date.UTC(2040, 2, 1), status: 'proposal-only',
        rollbackPoint: '<img src=x onerror="window.leak=true">', before: false, after: true }] });
    H.settings.open('learning');
  });
  const panel = page.locator('[data-anchor="learning-replay"]');
  const toggle = panel.getByRole('switch');
  await toggle.focus();
  await page.keyboard.press('Space');
  await panel.getByText(/正在回放/).waitFor();
  assert.ok(await toggle.evaluate(el => el === document.activeElement));
  assert.ok(await panel.getByRole('button', { name: '重试已授权故障' }).isDisabled());
  assert.equal(await panel.locator('img').count(), 0);
  const widths = await panel.evaluate(el => ({
    visible: el.clientWidth, content: el.scrollWidth,
    overflow: [...el.querySelectorAll('*')].filter(node => node.getBoundingClientRect().right > el.getBoundingClientRect().right)
      .map(node => [node.className || node.tagName, node.clientWidth, node.scrollWidth]),
  }));
  assert.ok(widths.content <= widths.visible + 1, JSON.stringify(widths));
  assert.deepEqual(await page.evaluate(() => window.calls.map(c => c.body.action)), ['view', 'enable']);
});
