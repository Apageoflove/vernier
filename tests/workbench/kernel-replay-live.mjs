import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

async function serve(runtime, project, id) {
  globalThis.fetch = async () => { throw Error('Offline fixture'); };
  const { createChatEngine } = await import('../../src/chat/engine.ts');
  const { createEventBus, openChatStore, defaultSettings } = await import('../../src/chat/store.ts');
  const { startWorkbench } = await import('../../src/workbench/server.ts');
  const { fauxProvider, fauxAssistantMessage } = await import('../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js');
  const faux = fauxProvider({ provider: 'faux', api: 'faux', models: [{ id: 'faux-1', input: ['text'] }] });
  const info = { id: 'faux/faux-1', label: 'Synthetic', source: 'custom', providerId: 'faux', contextWindow: 128000, maxOutputTokens: 4096, toolCall: true };
  const models = { list: () => [info], pick: () => info, get: id => id === info.id ? info : null, listProviders: () => [], register: async registry => {
    registry.registerNativeProvider(faux.provider);
    return registry.getModel('faux', 'faux-1');
  } };
  const store = openChatStore(runtime);
  const bus = createEventBus({ runtime, origin: id => store.getConversation(id)?.origin });
  const settings = { get: defaultSettings };
  const engine = createChatEngine({ store, bus, runtime, models, settings: settings.get });
  if (!id) {
    const { approveHooks } = await import('../../src/chat/user-hooks.ts');
    approveHooks(runtime, store, [], { hooks: { Stop: [{ hooks: [{ type: 'builtin', name: 'verify-gate' }] }] } });
    id = engine.createConversation({ project, modelId: info.id }).id;
    faux.setResponses([fauxAssistantMessage('Synthetic reply')]);
    const { turn } = await engine.runToCompletion(id, { text: 'Synthetic replay turn', access: 'read' });
    assert.equal(turn.status, 'done');
  }
  const server = await startWorkbench({ list: () => [] }, { port: 0, chat: { engine, bus, models, settings, skills: { list: () => [] } } });
  process.once('disconnect', async () => { await server.close(); await engine.close(); store.db.close(); });
  process.send({ url: server.url, id });
}

async function verify() {
  assert.ok(process.env.AGENT_BROWSER_CDP && process.env.AGENT_BROWSER_SESSION, 'Assigned desktop pane required');
  const dir = mkdtempSync(join(process.env.HARNESS_DATA_ROOT, 'm0-gui-'));
  const project = join(dir, 'project');
  mkdirSync(project);
  const runtime = join(dir, 'runtime');
  const env = { ...process.env, HARNESS_DATA_ROOT: dir, HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, PI_CODING_AGENT_DIR: join(dir, 'pi'), AGENT_BROWSER_SOCKET_DIR: join(dir, 'browser') };
  mkdirSync(env.AGENT_BROWSER_SOCKET_DIR);
  const run = (cmd, args, output = 'pipe') => execFileSync(cmd, args, { cwd: dir, env, encoding: 'utf8', timeout: 45000, stdio: ['ignore', output, 'ignore'], maxBuffer: 16 << 20 });
  const browser = (...args) => {
    try {
      return run('agent-browser', ['--cdp', env.AGENT_BROWSER_CDP, ...args], args[0] === 'open' ? 'ignore' : 'pipe');
    } catch (error) {
      // The full command line contains the desktop endpoint and the workbench capability.
      throw Error(`agent-browser ${args[0]} failed (${error.code ?? error.status})`);
    }
  };
  let id = '', previous;
  for (const phase of ['initial', 'restart']) {
    const child = fork(fileURLToPath(import.meta.url), ['serve', runtime, project, id], { env, cwd: dir });
    const exit = once(child, 'exit');
    try {
      const [info] = await Promise.race([once(child, 'message'), exit.then(([code]) => { throw Error(`Fixture exited ${code}`); })]);
      id = info.id;
      browser('open', info.url);
      const selector = `.conv[data-id="${id}"]`;
      browser('wait', selector);
      browser('eval', `document.querySelector(${JSON.stringify(selector)}).click()`);
      browser('wait', '--text', '事件回放');
      browser('eval', `document.querySelector(".session-replay > summary").click()`);
      browser('wait', '--fn', `document.querySelector('.session-replay[open] pre')?.textContent.trim().startsWith('[')`);
      const gui = JSON.parse(browser('get', 'text', '.session-replay[open] pre'));
      const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
      const rows = JSON.parse(run(process.execPath, [cli, '--runtime', runtime, 'replay', JSON.stringify({ session_id: id })]));
      assert.deepEqual(gui, rows);
      assert.ok(rows.every(row => row.session_id === id && row.visibility === 'session'));
      const route = rows.find(row => row.type === 'model_routed');
      assert.ok(route);
      assert.deepEqual([route.payload.tier, route.payload.actualModel, route.payload.reason, route.payload.trigger, route.agent_id],
        ['legacy', 'faux/faux-1', 'custom', 'turn', 'main']);
      const hook = gui.find(row => row.type === 'hook_fired' && row.payload.hook === 'Stop');
      assert.ok(hook?.payload.runId);
      assert.ok(hook.payload.turnId);
      assert.ok(hook.payload.outcome);
      if (previous) assert.deepEqual(rows, previous);
      previous = rows;
      const json = JSON.stringify(rows);
      writeFileSync(join(dir, `${phase}-cli.json`), json);
      writeFileSync(join(dir, `${phase}-gui.json`), JSON.stringify(gui));
      console.log(JSON.stringify({ phase, dir, id, pid: child.pid, events: rows.length, sha256: createHash('sha256').update(json).digest('hex') }));
    } finally {
      if (child.connected) child.disconnect();
      await exit;
    }
  }
}
if (process.argv[2] === 'serve') await serve(...process.argv.slice(3));
else await verify();
