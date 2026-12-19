/** Exercise two simultaneous manual turns through the local mission workbench, with no live provider. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { dualProject, localPath } from '../helpers/dual-project.ts';
import { missionOperator } from '../../src/chat/mission-control.ts';
import { startWorkbench } from '../../src/workbench/server.ts';

/** Delay only the operator stream. Capture delivered cursors and the first real frame on reconnect. */
function instrumentMission() {
  const fetch = window.fetch.bind(window);
  const probe = window.missionProbe = {
    arrivals: [],
    hold() { this.gate = Promise.withResolvers(); },
    disconnect() {
      this.controller.abort();
      this.gate.resolve();
      this.gate = null;
      return this.cursor;
    },
  };
  window.fetch = async (url, options) => {
    const since = url === '/api/chat/events' && JSON.parse(options.body).since;
    if (since?.mission?.scope !== 'all') return fetch(url, options);
    const controller = probe.controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, options.signal]);
    const response = await fetch(url, { ...options, signal });
    if (!response.ok || !response.body) return response;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let pending = '';
    return { ok: true, body: { getReader: () => ({
      async read() {
        const chunk = await reader.read();
        if (chunk.done) return chunk;
        if (probe.gate) {
          probe.blocked = true;
          await probe.gate.promise;
          signal.throwIfAborted();
        }
        pending += decoder.decode(chunk.value, { stream: true });
        const lines = pending.split('\n');
        pending = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          const frame = JSON.parse(line.slice(5));
          probe.cursor = frame.cursor;
          for (const row of frame.rows) probe.arrivals.push({
            turn: row.turnId, seq: frame.cursor.watermark, state: row.operatorPause || row.state, at: Date.now(),
          });
          if (since.cursor && !probe.recovery) probe.recovery = {
            since, kind: frame.kind, turns: frame.rows.map(row => row.turnId), at: Date.now(),
          };
        }
        return chunk;
      },
    }) } };
  };
}

/** Use the same isolated Chromium and authenticated local server as the mission panel tests. */
async function openPanel({ root, chat }) {
  const tools = localPath(process.env.HARNESS_PLAYWRIGHT_ROOT);
  const executablePath = localPath(process.env.HARNESS_LOCAL_UI_CHROMIUM);
  const { chromium } = await import(pathToFileURL(localPath(join(tools, 'playwright/node_modules/playwright/index.mjs'))).href);
  const board = await startWorkbench({ list: () => ({ tasks: [] }) }, { port: 0, ssePingMs: 60_000, chat });
  let context;
  const close = async () => {
    try { await context?.close(); }
    finally { await board.close(); }
  };
  try {
    const { origin, hostname } = new URL(board.url);
    assert.equal(hostname, '127.0.0.1');
    context = await chromium.launchPersistentContext(join(root, 'profile'), {
      executablePath, headless: true, serviceWorkers: 'block', timeout: 6000, viewport: { width: 1600, height: 1100 },
      env: {
        SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, SystemDrive: process.env.SystemDrive,
        TEMP: root, TMP: root, TMPDIR: root, USERPROFILE: root, HOME: root, HOMEDRIVE: 'E:', HOMEPATH: root.slice(2),
        APPDATA: join(root, 'roaming'), LOCALAPPDATA: join(root, 'local'), XDG_CACHE_HOME: join(root, 'cache'),
      },
      args: ['--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        '--disk-cache-dir=' + join(root, 'cache')],
    });
    context.setDefaultTimeout(5500);
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await context.addInitScript(instrumentMission);
    const page = await context.newPage();
    await page.goto(board.url);
    await page.locator('#conn.open').waitFor();
    await page.locator('#automation-tab').click();
    await page.getByRole('combobox', { name: '中台范围' }).click();
    await page.getByRole('option', { name: '全部', exact: true }).click();
    await page.locator('.automation-nav-item').filter({ hasText: '运行控制' }).click();
    await page.waitForFunction(() => window.missionProbe.cursor);
    return { page, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Check the human-readable title against both parts of the durable row identity. */
async function visibleRow(page, owner, run) {
  const row = page.locator('#automation-mission [data-mission-row]').filter({ has: page.getByText(owner.title, { exact: true }) });
  await row.waitFor();
  assert.deepEqual(JSON.parse(await row.getAttribute('data-mission-row')), [owner.id, run.turnId]);
  return row;
}

/** Bind the clicked button, outbound command and host receipt to one session and turn. */
function operator(page, owner, run, t) {
  return async (action, name) => {
    const row = await visibleRow(page, owner, run);
    const [response] = await Promise.all([
      page.waitForResponse(reply => new URL(reply.url()).pathname === '/api/chat/mission-control/actions'),
      row.getByRole('button', { name, exact: true }).click(),
    ]);
    const { scope, command } = response.request().postDataJSON();
    assert.deepEqual(scope, { scope: 'all' });
    assert.equal(command.action, action);
    assert.equal(command.conversationId, owner.id);
    assert.equal(command.turnId, run.turnId);
    const result = await response.json();
    assert.equal(result.status, 'applied', JSON.stringify(result));
    assert.ok(result.receiptId);
    t.diagnostic(JSON.stringify({ action, turn: run.turnId, key: command.idempotencyKey, receipt: result.receiptId, at: Date.now() }));
    return result.receiptId;
  };
}

test('B completes its own cross-file task with a read-only expert while A awaits approval', { timeout: 25_000 }, async t => {
  const fixture = await dualProject(t);
  const { a, b, resumeB, start, current, why, wait } = fixture;
  const { page, close } = await openPanel(fixture);
  try {
    const [alpha, beta] = await start();
    const rowA = await visibleRow(page, a, alpha);
    const rowB = await visibleRow(page, b, beta);
    await rowA.getByText('等待处理', { exact: true }).waitFor();
    await rowB.getByText('执行中', { exact: true }).waitFor();
    const onScreen = await page.locator('#automation-mission [data-mission-row] strong').evaluateAll(titles =>
      titles.filter(title => {
        const rect = title.getBoundingClientRect();
        return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === title;
      }).map(title => title.textContent));
    assert.deepEqual(onScreen.sort(), [a.title, b.title].sort());
    await wait(() => current(alpha).blocks.some(block => block.kind === 'approval' && block.decision === 'pending'));
    assert.equal(current(beta).status, 'running');
    await page.evaluate(() => window.missionProbe.hold());
    resumeB();
    await wait(() => current(beta).status !== 'running');
    assert.equal(current(beta).status, 'done');
    await page.waitForFunction(() => window.missionProbe.blocked);
    assert.ok(await rowB.getByText('执行中', { exact: true }).isVisible());
    const cursor = await page.evaluate(() => window.missionProbe.disconnect());
    assert.ok(cursor.watermark < fixture.chat.bus.replayFloor, 'B must outgrow the replay window');
    await rowB.getByText('已完成', { exact: true }).waitFor();
    await rowA.getByText('等待处理', { exact: true }).waitFor();
    const recovery = await page.evaluate(() => window.missionProbe.recovery);
    assert.deepEqual(recovery.since, { mission: { scope: 'all' }, cursor });
    assert.equal(recovery.kind, 'snapshot');
    assert.deepEqual(recovery.turns.sort(), [alpha.turnId, beta.turnId].sort());
    assert.equal(await page.locator('#automation-mission [data-mission-row]').count(), 2);
    const route = why(beta).expertRoutes.items;
    assert.equal(route.length, 1);
    assert.equal(route[0].expert, 'explore');
    assert.equal(route[0].dispatched, true);
    assert.equal(route[0].reason, 'dispatched');
    assert.equal(current(beta).blocks.filter(block => block.kind === 'subagent').length, 1);
    assert.match(route[0].fingerprint, /^[0-9a-f]{64}$/);
    const [child] = current(beta).blocks.filter(block => block.kind === 'subagent');
    assert.equal(child.status, 'completed');
    assert.equal(child.agentType, route[0].expert);
    assert.equal(child.modelId, b.modelId);
    assert.deepEqual(child.delegation.files, ['contract.txt', 'double.mjs', 'double.test.mjs']);
    assert.ok(child.childTurns.every(block => block.kind !== 'tool' || block.name === 'read'));
    assert.ok(current(beta).blocks.some(block => block.kind === 'tool' && block.name === 'read'
      && block.status === 'done' && block.result.includes('value * 2')));
    assert.equal(child.delegation.writer, false);
    assert.ok(child.childTurns.some(block => block.kind === 'tool' && block.name === 'read' && block.status === 'done'));
    assert.match(readFileSync(join(b.project, 'double.mjs'), 'utf8'), /value \* 2/);
    assert.match(readFileSync(join(b.project, 'double.test.mjs'), 'utf8'), /double\(7\)/);
    assert.equal(existsSync(join(a.project, 'boundary.test.mjs')), false);
    assert.equal(why(alpha).expertRoutes.items[0].reason, 'simple-task');
    const act = operator(page, a, alpha, t);
    await act('pause', '暂停');
    await rowA.getByText('正在暂停', { exact: true }).waitFor();
    await act('approve', '同意 write');
    await rowA.getByText('已暂停', { exact: true }).waitFor();
    assert.equal(existsSync(join(a.project, 'boundary.test.mjs')), false);
    const steer = '仅覆盖零值，保留原函数。';
    await rowA.getByRole('textbox', { name: '调整指令' }).fill(steer);
    const request = page.waitForRequest(req => new URL(req.url()).pathname === '/api/chat/mission-control/actions');
    const receipt = await act('steer', '提交调整');
    const duplicate = await page.evaluate(({ scope, command }) => H.api.missionAct(scope, command), (await request).postDataJSON());
    assert.deepEqual(duplicate, { status: 'duplicate', receiptId: receipt });
    assert.equal(current(alpha).messages.filter(message => message.id === receipt && message.text === steer).length, 1);
    assert.ok(!current(beta).messages?.some(message => message.id === receipt));
    await act('resume', '恢复');
    await rowA.getByText('已完成', { exact: true }).waitFor();
    assert.equal(current(alpha).status, 'done');
    assert.equal(current(alpha).blocks.some(block => block.kind === 'subagent'), false);
    assert.match(readFileSync(join(a.project, 'boundary.test.mjs'), 'utf8'), /clamp\(0\)/);
    assert.ok(why(alpha).steers.items.some(entry => entry.steerId === receipt));
    assert.ok(await rowB.getByText('已完成', { exact: true }).isVisible());
    assert.equal(fixture.events.filter(event => event.type === 'steer_delivered' && event.payload.steerId === receipt).length, 1);
    assert.equal(readFileSync(join(a.project, 'clamp.mjs'), 'utf8'), 'export const clamp = value => Math.max(0, value);\n');
    assert.equal(existsSync(join(a.project, 'double.mjs')), false);
    assert.equal(existsSync(join(b.project, 'boundary.test.mjs')), false);
    const arrivals = await page.evaluate(() => window.missionProbe.arrivals);
    for (const [index, owner, run] of [[0, a, alpha], [1, b, beta]]) {
      const record = why(run);
      const phases = arrivals.filter(frame => frame.turn === run.turnId);
      assert.ok(phases.some(frame => frame.state === (owner === a ? 'waiting' : 'running')));
      assert.equal(phases.at(-1).state, 'completed');
      const checks = current(run).blocks.filter(block => block.kind === 'tool' && block.name === fixture.chat.settings.get().shell);
      assert.equal(checks.length, 1);
      assert.equal(checks[0].status, 'done');
      assert.match(checks[0].result, /^# pass 1$/m);
      assert.match(checks[0].result, /^# fail 0$/m);
      assert.match(checks[0].result, owner === a ? /ok 1 - zero boundary/ : /ok 1 - double seven/);
      const files = owner === a ? ['boundary.test.mjs'] : ['double.mjs', 'double.test.mjs'];
      const hashes = files.map(file => [file, createHash('sha256').update(readFileSync(join(owner.project, file))).digest('hex')]);
      const stream = fixture.events.filter(event => event.type === 'delta' && event.turnId === run.turnId);
      assert.ok(stream.length > 1 && stream.every(event => event.conversationId === owner.id));
      assert.ok(stream.map(event => event.delta).join('').includes(owner === a ? '甲：' : '乙：'));
      assert.equal(fixture.chat.engine.getConversation(owner.id).turns.length, 1);
      assert.equal(current(run).modelId, owner.modelId);
      assert.equal(record.result.status, 'done');
      assert.ok(record.usage.totals.totalTokens > 0);
      assert.equal(record.usage.steps.items.some(step => step.stage === 'child'), owner === b);
      const expert = record.expertRoutes.items[0];
      t.diagnostic(JSON.stringify({ project: fixture.ids[index], session: owner.id, turn: run.turnId, model: owner.modelId,
        child: owner === b ? { id: child.agentId, files: child.delegation.files, writer: child.delegation.writer } : null,
        reason: expert.reason, expert: expert.expert, fingerprint: expert.fingerprint,
        firstSeq: stream[0].seq, lastSeq: stream.at(-1).seq, tokens: record.usage.totals.totalTokens,
        start: record.result.startedAt, end: record.result.endedAt, elapsedMs: record.result.elapsedMs,
        phases: phases.filter((frame, i) => !i || frame.state !== phases[i - 1].state),
        hashes, test: checks[0].result.match(/^ok 1 - .+$/m)[0] }));
    }
    t.diagnostic(JSON.stringify({ lastCursor: cursor.watermark, recovered: recovery.turns, arrival: recovery.at }));
  } finally { await close(); }
});

test('skipping B’s running test from the panel leaves A’s exact pending approval intact', { timeout: 25_000 }, async t => {
  const fixture = await dualProject(t);
  const { a, b, current, wait, events, chat } = fixture;
  const { page, close } = await openPanel(fixture);
  try {
    const [alpha, beta] = await fixture.startSlow();
    const rowA = await visibleRow(page, a, alpha);
    const rowB = await visibleRow(page, b, beta);
    await rowA.getByText('等待处理', { exact: true }).waitFor();
    const pending = () => current(alpha).blocks.find(block => block.kind === 'approval' && block.decision === 'pending')?.approvalId;
    const approval = pending();
    assert.ok(approval);
    const slow = () => events.find(event => event.type === 'tool_slow' && event.conversationId === b.id
      && event.payload.turnId === beta.turnId && event.payload.skippable);
    await wait(() => Boolean(slow()), 13_000);
    const { toolCallId, toolName } = slow().payload;
    const running = current(beta).blocks.find(block => block.kind === 'tool' && block.status === 'running');
    assert.match(running.result, /waiting-for-operator/);
    const button = '跳过工具 ' + toolName;
    await rowB.getByRole('button', { name: button, exact: true }).waitFor({ timeout: 2500 }).catch(error => {
      const controls = chat.missionControl.controls(missionOperator, b.id).map(card => [card.action, card.resourceId]);
      assert.fail(JSON.stringify({ slow: toolCallId, block: running.id, row: b.id, seq: slow().seq,
        source: slow().payload.at, controls, error: error.message }));
    });
    await operator(page, b, beta, t)('skip', button);
    await rowB.getByText('已完成', { exact: true }).waitFor();
    assert.equal(current(beta).status, 'done');
    const skipped = events.filter(event => event.type === 'tool_skipped');
    assert.deepEqual(skipped.map(event => [event.conversationId, event.payload.turnId, event.payload.toolCallId]),
      [[b.id, beta.turnId, toolCallId]]);
    const result = current(beta).blocks.find(block => block.id === running.id).result;
    assert.match(result, /waiting-for-operator/);
    assert.match(result, /跳过/);
    assert.equal(pending(), approval);
    assert.equal(existsSync(join(a.project, 'boundary.test.mjs')), false);
    await operator(page, a, alpha, t)('cancel', '取消轮次');
    await rowA.getByText('已取消', { exact: true }).waitFor();
    assert.equal(current(alpha).status, 'aborted');
    assert.equal(chat.engine.getConversation(b.id).turns.length, 1);
    assert.equal(existsSync(join(a.project, 'boundary.test.mjs')), false);
  } finally { await close(); }
});
