/** Verify mission recovery, scope isolation and approval receipts over loopback in an isolated Chromium. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const actionPath = '/api/chat/mission-control/actions';
const duration = ({ smoke: 3, full: 600 })[process.env.HARNESS_MISSION_PROBE] ?? 0;
const configured = process.env.HARNESS_LOCAL_UI_CHROMIUM && process.env.HARNESS_PLAYWRIGHT_ROOT
  && process.env.HARNESS_DATA_ROOT && process.env.HARNESS_TEST_TMP;

/** Resolve an existing, local E: path through any junctions before using it. */
function ePath(value, name) {
  assert.ok(value && /^E:[\\/]/i.test(value), `${name} must be an absolute E: path`);
  const actual = realpathSync(value);
  assert.match(actual, /^E:[\\/]/i, `${name} resolves off E:`);
  return actual;
}

/** Wrap only tagged mission fetches and retain real response bytes for the late-frame test. */
function installMissionTransport() {
  const realFetch = window.fetch.bind(window);
  const transport = { connections: [] };
  window.missionFixture = transport;
  window.fetch = async (url, options) => {
    const since = url === '/api/chat/events' && JSON.parse(options.body).since;
    if (!since?.mission) return realFetch(url, options);
    const controller = new AbortController();
    const connection = { since, disconnect: () => controller.abort(), retired: false, held: false, delivered: false };
    transport.connections.push(connection);
    options.signal.addEventListener('abort', () => { connection.retired = true; }, { once: true });
    const signal = AbortSignal.any([options.signal, controller.signal]);
    if (transport.reconnectGate) await transport.reconnectGate;
    const response = await realFetch(url, { ...options, signal });
    if (!response.ok || !response.body) return response;
    const reader = response.body.getReader();
    return {
      ok: true,
      body: { getReader: () => ({
        async read() {
          const chunk = await reader.read();
          if (connection.hold && !chunk.done) {
            connection.held = true;
            await connection.hold;
            connection.delivered = true;
          }
          return chunk;
        },
      }) },
    };
  };
}

/** Wait for exact mission rows using the real rendered controls and DOM. */
async function waitForRows(page, sessions) {
  await page.waitForFunction(expected => {
    const rows = [...document.querySelectorAll('#automation-mission [data-mission-row]')];
    return JSON.stringify(rows.map(row => JSON.parse(row.dataset.missionRow)[0]).sort()) === JSON.stringify(expected);
  }, [...sessions].sort());
}

/** Drive the accessible scope widget, which wraps the native select. */
async function selectScope(page, name) {
  await page.getByRole('combobox', { name: '中台范围' }).click();
  await page.getByRole('option', { name, exact: true }).click();
}

test('Chromium mission SSE resumes both projects, retires old scope, and replays a durable approval across tabs', {
  timeout: 30_000 + duration * 1_000,
  skip: configured ? false : 'Set HARNESS_LOCAL_UI_CHROMIUM, HARNESS_PLAYWRIGHT_ROOT, HARNESS_DATA_ROOT and HARNESS_TEST_TMP to managed E: paths',
}, async t => {
  const executablePath = ePath(process.env.HARNESS_LOCAL_UI_CHROMIUM, 'HARNESS_LOCAL_UI_CHROMIUM');
  const tools = ePath(process.env.HARNESS_PLAYWRIGHT_ROOT, 'HARNESS_PLAYWRIGHT_ROOT');
  const playwrightPath = ePath(join(tools, 'playwright/node_modules/playwright/index.mjs'), 'Playwright entry point');
  const dataRoot = ePath(process.env.HARNESS_DATA_ROOT, 'HARNESS_DATA_ROOT');
  const scratch = ePath(process.env.HARNESS_TEST_TMP, 'HARNESS_TEST_TMP');
  const scratchPath = relative(dataRoot, scratch);
  assert.ok(!isAbsolute(scratchPath) && scratchPath.split(sep)[0] !== '..', 'Scratch must resolve within HARNESS_DATA_ROOT');
  const fixture = mkdtempSync(join(scratch, 'mission-chromium-'));
  let store;
  t.after(() => {
    store?.db.close();
    const cleanupTarget = ePath(fixture, 'Chromium fixture');
    assert.equal(cleanupTarget, fixture, 'Refusing to clean a redirected fixture');
    assert.equal(dirname(cleanupTarget), scratch, 'Refusing to clean outside the verified scratch directory');
    rmSync(cleanupTarget, { recursive: true, maxRetries: 3 });
  });
  const directories = Object.fromEntries(['runtime', 'profile', 'temp', 'cache', 'appdata', 'localappdata', 'home'].map(name => {
    const path = join(fixture, name);
    mkdirSync(path);
    return [name, path];
  }));
  const testRepo = resolve(import.meta.dirname, '../..');
  const source = resolve(process.env.HARNESS_MISSION_SOURCE?.trim() || testRepo);
  const load = path => import(pathToFileURL(join(source, path)).href);
  const [{ chromium }, { openChatStore, defaultSettings }, { createEventBus }, { createMissionControl, missionOperator }, { startWorkbench }] =
    await Promise.all([import(pathToFileURL(playwrightPath).href), load('src/chat/store.ts'), load('src/chat/events.ts'),
      load('src/chat/mission-control.ts'), load('src/workbench/server.ts')]);
  store = openChatStore(directories.runtime);
  const bus = createEventBus({ capacity: 16 });
  const calls = [];
  const at = '2026-12-11T01:00:00.000Z';
  for (const project of ['alpha', 'beta']) {
    const id = `session-${project}`;
    store.saveConversation({ id, title: `Project ${project}`, project: join(fixture, project), origin: 'user',
      pinned: false, archived: false, createdAt: at, updatedAt: at, lastStatus: 'running', unread: false,
      modelId: null, mode: 'chat', permission: 'ask', thinking: 'off' });
    store.saveTurn({ id: `turn-${project}`, conversationId: id, startedAt: at, endedAt: null, status: 'running',
      blocks: [{ kind: 'approval', id: `block-${project}`, approvalId: `approval-${project}`, toolName: 'fixture',
        summary: `Initial ${project}`, decision: 'pending' }],
      attachments: [], modelId: null, usage: null, userText: '', undone: false });
  }
  const engine = {
    /** These empty project sessions have no requirements. A turn event requests a read-only refresh. */
    ledger(id, method) {
      assert.ok(store.getConversation(id));
      assert.equal(method, 'GET');
      return [];
    },
    listConversations: () => store.listConversations(),
    getConversation: id => ({ conversation: store.getConversation(id), turns: store.listTurns(id) }),
    async send(id, input) {
      const turn = store.getTurn('turn-alpha');
      const q = turn.blocks.find(item => item.kind === 'question' && item.questionId === input.questionId);
      assert.ok(q);
      calls.push([id,input]);
      q.answer = input.text;
      store.saveTurn(turn);
      bus.emit({ type:'turn',turn });
      return { turnId:turn.id };
    },
    resolveApproval(id, decision) {
      calls.push([id, decision]);
      const turn = store.getTurn('turn-alpha');
      assert.equal(turn.blocks[0].approvalId, id);
      turn.blocks[0].decision = decision;
      store.saveTurn(turn);
    },
  };
  const missionControl = createMissionControl({ store, engine, bus, projectIdFor: owner => owner.id.slice('session-'.length) });
  const published = [];
  if (duration) {
    const live = missionControl.subscribeLive;
    missionControl.subscribeLive = (access,scope,cursor,write,stop) => live(access,scope,cursor,(frame,resume) => {
      const ticks = frame.rows.filter(row => row.excerpt?.startsWith('probe-')).map(row => row.excerpt);
      if (ticks.length) published.push([frame.eventId,frame.publishedAt,ticks]);
      return write(frame,resume);
    },stop);
  }
  const { createWorkbenchAutomation } = await load('src/chat/automation.ts');
  const automation = createWorkbenchAutomation(directories.runtime, store, bus);
  let board;
  let context;
  try {
    board = await startWorkbench({ list: () => ({ tasks: [] }) }, {
      port: 0, ssePingMs: 60_000, chat: { engine, bus, missionControl, automation, settings: { get: defaultSettings },
        models: { list: () => [] }, skills: { list: () => [] } },
    });
    const origin = new URL(board.url).origin;
    assert.equal(new URL(origin).hostname, '127.0.0.1');
    context = await chromium.launchPersistentContext(directories.profile, {
      executablePath, headless: true, serviceWorkers: 'block', timeout: 5_000,
      env: {
        SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, SystemDrive: process.env.SystemDrive,
        TEMP: directories.temp, TMP: directories.temp, TMPDIR: directories.temp, USERPROFILE: directories.home,
        HOME: directories.home, HOMEDRIVE: 'E:', HOMEPATH: directories.home.slice(2),
        APPDATA: directories.appdata, LOCALAPPDATA: directories.localappdata, XDG_CACHE_HOME: directories.cache,
      },
      args: ['--disable-background-networking', '--no-proxy-server', `--disk-cache-dir=${directories.cache}`,
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
    });
    context.setDefaultTimeout(4_000);
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (source !== testRepo && url.pathname === '/automation.js') {
        return route.fulfill({ path: join(testRepo, 'workbench', 'automation.js'), contentType: 'text/javascript' });
      }
      return route.continue();
    });
    await context.addInitScript(installMissionTransport);

    const openPanel = async session => {
      const page = await context.newPage();
      await page.goto(board.url);
      await page.locator('#conn.open').waitFor();
      if (session) {
        await page.evaluate(id => H.actions.open(id), session);
        assert.equal(await page.evaluate(() => H.state.currentId), session);
      }
      await page.locator('#automation-tab').click();
      await selectScope(page, '全部');
      await page.locator('.automation-nav-item').filter({ hasText: '运行控制' }).click();
      return page;
    };
    const update = (project, summary) => {
      const turn = store.getTurn(`turn-${project}`);
      turn.blocks[0].summary = summary;
      store.saveTurn(turn);
      bus.emit({ type: 'turn', turn });
    };
    const all = { scope: 'all' };
    const first = await openPanel('session-alpha');
    const panel = first.locator('#automation-mission');
    await waitForRows(first, ['session-alpha', 'session-beta']);
    const cursor = missionControl.project(missionOperator, all).cursor;

    await first.evaluate(() => {
      const transport = window.missionFixture;
      transport.reconnectGate = new Promise(resolve => { transport.resume = resolve; });
      transport.connections.at(-1).disconnect();
    });
    await first.waitForFunction(() => window.missionFixture.connections.length === 2);
    await panel.getByText('Initial alpha', { exact: false }).waitFor();
    update('alpha', 'Recovered alpha');
    update('beta', 'Recovered beta');
    await first.evaluate(() => window.missionFixture.resume());
    await panel.getByText('Recovered alpha', { exact: false }).waitFor();
    await panel.getByText('Recovered beta', { exact: false }).waitFor();
    await waitForRows(first, ['session-alpha', 'session-beta']);
    assert.deepEqual(await first.evaluate(() => window.missionFixture.connections[1].since), { mission: all, cursor });

    await first.evaluate(() => {
      const old = window.missionFixture.connections[1];
      old.hold = new Promise(resolve => { old.release = resolve; });
    });
    update('beta', 'Retired connection marker');
    await first.waitForFunction(() => window.missionFixture.connections[1].held);
    await selectScope(first, '当前项目');
    await waitForRows(first, ['session-alpha']);
    assert.deepEqual(await first.evaluate(() => window.missionFixture.connections.at(-1).since),
      { mission: { scope: 'project', conversationId: 'session-alpha' }, cursor: null });
    assert.equal(await first.evaluate(() => window.missionFixture.connections[1].retired), true);
    await first.evaluate(() => window.missionFixture.connections[1].release());
    await first.waitForFunction(() => window.missionFixture.connections[1].delivered);
    await waitForRows(first, ['session-alpha']);
    assert.equal(await panel.getByText('Retired connection marker', { exact: false }).count(), 0);

    const second = await openPanel();
    await waitForRows(second, ['session-alpha', 'session-beta']);
    await second.locator('#automation-mission').getByText('Retired connection marker', { exact: false }).waitFor();
    await first.bringToFront();
    await waitForRows(first, ['session-alpha']);
    const requests = [];
    const replies = [];
    await first.route(`**${actionPath}`, async route => {
      requests.push(route.request().postDataJSON());
      const response = await route.fetch({ maxRedirects: 0 });
      replies.push({ http: response.status(), ...await response.json() });
      if (requests.length === 1) await route.abort('failed');
      else await route.fulfill({ response });
    });
    const approval = panel.getByRole('button', { name: '同意 fixture', exact: true });
    const expectedCard = missionControl.controls(missionOperator, 'session-alpha').find(card => card.action === 'approve');
    assert.ok(expectedCard);
    await approval.click();
    await panel.getByText('操作暂不可用，可以重试。', { exact: true }).waitFor();
    await approval.waitFor({ state: 'hidden' });
    const retry = panel.getByRole('button', { name: '重试上次操作', exact: true });
    await retry.focus();
    assert.equal(await retry.evaluate(button => button === document.activeElement), true);
    await retry.click();
    await panel.getByText('此操作已执行，已确认原回执。', { exact: true }).waitFor();
    await retry.waitFor({ state: 'hidden' });
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1], requests[0]);
    const [request] = requests;
    const [applied] = replies;
    const { idempotencyKey, ...card } = request.command;
    assert.match(idempotencyKey, /^[0-9a-f-]{36}$/i);
    assert.deepEqual(card, expectedCard);
    assert.deepEqual(request.scope, { scope: 'project', conversationId: 'session-alpha' });
    assert.equal(typeof applied.receiptId, 'string');
    assert.deepEqual(applied, { http: 200, status: 'applied', receiptId: applied.receiptId });
    assert.deepEqual(replies[1], { http: 200, status: 'duplicate', receiptId: applied.receiptId });
    await second.bringToFront();
    const duplicate = await second.evaluate(({ scope, command }) => H.api.missionAct(scope, command), request);
    assert.deepEqual(duplicate, { status: 'duplicate', receiptId: applied.receiptId });
    assert.deepEqual(calls, [['approval-alpha', 'allow']]);

    // The sidebar enters the production live projection, not the legacy approval feed above.
    const errors = [];
    second.on('pageerror', error => errors.push(error.message));
    second.on('console', message => { if (message.type() === 'error') errors.push([message.location().url, message.text()]); });
    await second.locator('#btn-control-center').click();
    const cockpit = second.locator('#automation-mission');
    await cockpit.locator('.mission-select').nth(1).waitFor();
    assert.equal(await second.evaluate(() => window.missionFixture.connections.at(-1).since.live),true);
    assert.equal(await cockpit.locator('.mission-select').count(),2);
    const find = cockpit.getByRole('searchbox', { name:'搜索会话' });
    await find.fill('alpha');
    assert.equal(await cockpit.locator('.mission-select').count(),1);
    const active = store.getTurn('turn-alpha');
    active.blocks.push({kind:'text',id:'output',text:'同步后的可见消息'});
    store.saveTurn(active);
    bus.emit({ type:'turn',turn:active });
    await cockpit.locator('.mission-output').filter({hasText:'同步后的可见消息'}).waitFor();
    assert.ok(await find.evaluate(input => document.activeElement === input));
    assert.equal(await cockpit.locator('[data-signature]').count(),0,'No copies of user content in HTML attributes');
    active.blocks.push({kind:'question',id:'block-q',questionId:'format',question:'输出格式',choices:['CSV','JSON']});
    store.saveTurn(active);
    bus.emit({type:'turn',turn:active});
    const answer = cockpit.getByRole('combobox',{name:'回答 · 输出格式'});
    await answer.click();
    await second.getByRole('option',{ name:'JSON',exact:true }).click();
    await cockpit.getByRole('button',{name:'提交回答'}).click();
    await answer.waitFor({state:'detached'});
    assert.deepEqual(calls.at(-1),['session-alpha',{questionId:'format',text:'JSON'}]);
    await cockpit.getByText(/提交回答 · 已执行/).waitFor();
    await find.fill('');
    await cockpit.locator('.mission-select').filter({ hasText:'Project beta' }).click();
    await cockpit.getByRole('heading', { name:'Project beta' }).waitFor();
    assert.equal(await cockpit.getByRole('button', { name:'同意 fixture',exact:true }).count(),0);
    for (const width of [1366, 900, 480]) {
      await second.setViewportSize({ width,height:768 });
      assert.ok(await cockpit.locator('.mission-deck').evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'overflow at ' + width);
    }
    if (duration) {
      await first.close();
      await second.setViewportSize({ width:1366,height:768 });
      await probeLive(second,store,engine,bus,published);
    }
    assert.deepEqual(errors,[]);
  } finally {
    try { await context?.close(); }
    finally {
      try { await board?.close(); }
      finally { missionControl.close(); automation.close?.(); }
    }
  }
});

/** Match each live row to the server's frame ID using its unique session and sample marker. */
async function probeLive(page,store,engine,bus,published) {
  const rows = Array.from({length:20},(_,n) => {
    const id = 'session-probe-' + n;
    store.saveConversation({...store.getConversation('session-alpha'),id,title:'任务 ' + n});
    const turn = { ...store.getTurn('turn-alpha'),id:'probe-turn-' + n,conversationId:id,
      blocks:[{kind:'text',id:'live',text:'准备中'}] };
    store.saveTurn(turn);
    return turn;
  });
  const current = new Map(rows.map(turn => [turn.id,turn]));
  engine.extensionContext = (_owner,id) => ({currentBlocks:() => current.get(id)?.blocks});
  bus.emit({type:'conversation',conversation:store.getConversation(rows[0].conversationId)});
  await page.waitForFunction(() => document.querySelectorAll('.mission-select').length === 22);
  await page.evaluate(() => {
    const list = document.querySelector('.mission-deck .automation-list');
    const seen = new Map();
    const wrong = [];
    const observer = new MutationObserver(() => {
      const marks = [];
      for (const node of list.querySelectorAll('[data-mission-row]')) {
        const text = node.querySelector('.mission-excerpt').textContent;
        if (!text.startsWith('probe-') || seen.has(text)) continue;
        if (node.dataset.missionRow !== 'session-' + text.split(':')[0]) wrong.push(text);
        seen.set(text,null);
        marks.push(text);
      }
      // The second animation frame follows a rendering opportunity, not proof of physical display scanout.
      if (marks.length) requestAnimationFrame(() => requestAnimationFrame(() => {
        const now = Date.now();
        for (const mark of marks) seen.set(mark,now);
      }));
    });
    observer.observe(list,{ childList:true,characterData:true,subtree:true });
    window.probeResult = () => ({ seen:[...seen],wrong });
  });
  const begin = performance.now();
  for (let tick=1; tick<=duration*10; tick++) {
    await delay(Math.max(0,begin + tick*100 - performance.now()));
    for (const [n,turn] of rows.entries()) {
      const text = 'probe-' + n + ':' + tick;
      turn.blocks[0].text = text;
      bus.emit({ type:'delta',conversationId:turn.conversationId,turnId:turn.id,field:'text',blockId:'live',delta:text });
    }
    if (tick % 100 === 0) console.log('mission-progress',tick, published.length, Math.round(performance.now()-begin));
  }
  const elapsed = performance.now()-begin;
  await delay(600);
  const {seen,wrong} = await page.evaluate(() => window.probeResult());
  const paints = new Map(seen);
  const paired = published.map(([id,at,marks]) => [id,at,marks.length,Math.max(...marks.map(mark => (paints.get(mark) ?? Infinity)-at))]);
  const times = paired.map(sample => sample[3]).sort((a,b) => a-b);
  const p95 = times[Math.ceil(times.length*.95)-1];
  console.log('mission-profile', JSON.stringify({elapsed,inputs:duration*200,frames:published.length,pairedRows:paints.size,wrong:wrong.length,p95,max:times.at(-1)}));
  for (let i=0;i<paired.length;i+=100) console.log('mission-pairs',JSON.stringify(paired.slice(i,i+100)));
  assert.deepEqual(wrong,[]);
  assert.ok(Number.isFinite(times.at(-1)) && times[0]>=0);
  assert.ok(p95<=250);
  assert.ok(elapsed<=duration*1000+1000);
  for (const n of rows.keys()) assert.ok(paints.has('probe-' + n + ':' + duration*10));
}
