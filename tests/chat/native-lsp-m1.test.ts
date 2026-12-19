import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { test } from 'node:test';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createChatHttp, type ChatHttpContext } from '../../src/chat/http.ts';
import { createEventBus, openChatStore } from '../../src/chat/store.ts';
import { projectLanguageSettings } from '../../src/chat/project-language-settings.ts';
import { tmpRoot } from '../helpers/platform.ts';
function setup(ids: string[], timeout = 1000) {
  mkdirSync(tmpRoot, { recursive: true });
  const root = mkdtempSync(join(tmpRoot, 'm1-lsp-'));
  const runtime = join(root, 'runtime'), project = join(root, 'project');
  mkdirSync(join(project, '.zhiheng'), { recursive: true });
  const config = { servers: ids.map(id => ({ id, languageId: 'json' })) };
  const configFile = join(project, '.zhiheng', 'lsp.json');
  writeFileSync(configFile, JSON.stringify(config));
  const document = join(project, 'sample.json');
  writeFileSync(document, '{"a":}');
  const dir = (id: string) => join(runtime, 'lsp-servers', id);
  for (const id of ids) {
    mkdirSync(dir(id), { recursive: true });
    copyFileSync(new URL('../fixtures/native-lsp-server.cjs', import.meta.url), join(dir(id), 'server.cjs'));
  }
  const store = openChatStore(runtime);
  const lsp = projectLanguageSettings(runtime, store, () => [], timeout);
  const router = createChatHttp({ bus: createEventBus(), skillSettings: lsp.handle } as Pick<ChatHttpContext, 'bus' | 'skillSettings'> as ChatHttpContext);
  const call = async (action: string, args: Record<string, unknown> = {}) => {
    let result: any;
    const handled = await router.handle('/api/chat/hooks/lsp/' + action, { method: 'POST' } as IncomingMessage, {} as ServerResponse, {
      readJson: async () => ({ project, ...args }), send: async (value) => { result = value; }, call: async (fn) => fn(), fail: (status, message) => { throw Error(status + ' ' + message); }, securityHeaders() { }
    });
    assert.equal(handled, true);
    return result;
  };
  const query = () => call('diagnostics', { path: 'sample.json', languageId: 'json' });
  return { root, runtime, project, document, configFile, config, dir, call, query, lsp, async close() { router.close(); await lsp.close(); store.db.close(); rmSync(root, { recursive: true, force: true }); } };
}
test('approved settings isolate failed initialize, stale diagnostics, restart and shutdown', async () => {
  const f = setup(['broken', 'healthy']);
  const pids: number[] = [];
  try {
    await assert.rejects(f.query());
    assert.equal(existsSync(join(f.dir('healthy'), 'events')), false);
    await f.call('approve', { trust: true, config: f.config });
    writeFileSync(join(f.dir('broken'), 'fail'), '1');
    const first = await f.query();
    assert.equal(first[0].status, 'error');
    assert.match(first[0].error, /timeout/i);
    assert.equal(first[1].diagnostics[0].message, 'current 1');
    rmSync(join(f.dir('broken'), 'fail'));
    writeFileSync(f.document, '{}');
    const next = await f.query();
    assert.deepEqual(next.map((r: {
      status: string;
    }) => r.status), ['ok', 'ok']);
    assert.equal(next[1].version, 2);
    assert.equal(next[1].diagnostics[0].message, 'current 2');
    assert.equal(next[1].uri, pathToFileURL(f.document).href);
    await assert.rejects(f.call('diagnostics', { languageId: 'json', path: '../runtime/private' }));
    writeFileSync(f.configFile, JSON.stringify({ servers: [] }));
    await assert.rejects(f.query());
    await f.call('revoke');
    for (const id of ['broken', 'healthy']) {
      const events = readFileSync(join(f.dir(id), 'events'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
      pids.push(...events.filter(e => e.pid).map(e => e.pid));
      assert.ok(events.some(e => e.method === 'exit'));
      if (id === 'healthy')
        assert.ok(events.some(e => e.method === 'textDocument/didChange'));
    }
  }
  finally {
    await f.close();
  }
  for (const pid of pids)
    assert.throws(() => process.kill(pid, 0));
});
test('installed VS Code JSON server diagnoses and clears an actual syntax error', { skip: !process.env.HARNESS_TEST_JSON_LSP }, async () => {
  const f = setup(['vscode-json'], 8000);
  try {
    copyFileSync(process.env.HARNESS_TEST_JSON_LSP!, join(f.dir('vscode-json'), 'server.mjs'));
    writeFileSync(join(f.dir('vscode-json'), 'server.cjs'), "import('./server.mjs');");
    await f.call('approve', { trust: true, config: f.config });
    const [broken] = await f.query();
    assert.equal(broken.status, 'ok', JSON.stringify(broken));
    assert.ok(broken.diagnostics.length);
    assert.equal(broken.uri,pathToFileURL(f.document).href);
    assert.equal(broken.version,1);
    assert.equal(broken.diagnostics[0].range.start.line,0);
    writeFileSync(f.document, '{"a":1}');
    const [fixed] = await f.query();
    assert.equal(fixed.status, 'ok', JSON.stringify(fixed));
    assert.deepEqual(fixed.diagnostics, []);
    assert.equal(fixed.version,2);
  }
  finally {
    await f.close();
  }
});
test('revocation interrupts hung initialization, removes temp directory and kills the child tree', async () => {
  const f = setup(['hung'], 8000);
  try {
    await f.call('approve', { trust: true, config: f.config });
    writeFileSync(join(f.dir('hung'), 'hang'), '1');
    const pending = f.query();
    const events = join(f.dir('hung'), 'events');
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !(existsSync(events) && readFileSync(events, 'utf8').includes('descendant')))
      await new Promise(r => setTimeout(r, 15));
    const logs = readFileSync(events, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const descendant = logs.find(event => event.descendant)?.descendant;
    assert.ok(descendant);
    await f.call('revoke');
    assert.equal((await pending)[0].status, 'error');
    await assert.rejects(f.query());
    assert.throws(() => process.kill(logs[0].pid, 0));
    assert.throws(() => process.kill(descendant, 0));
    assert.deepEqual(readdirSync(join(f.runtime, 'lsp-tmp')), []);
  }
  finally {
    await f.close();
  }
});
test('versionless publishers reopen on edit and config cannot supply commands', async () => {
  const f = setup(['legacy']);
  try {
    writeFileSync(join(f.dir('legacy'), 'versionless'), '1');
    const inspected = await f.call('inspect');
    assert.equal(inspected.trusted, false);
    await f.call('approve', { trust: true, config: inspected.config });
    assert.equal((await f.query())[0].diagnostics[0].message, 'current 1');
    writeFileSync(f.document, '[]');
    assert.equal((await f.query())[0].diagnostics[0].message, 'current 2');
    const log = readFileSync(join(f.dir('legacy'), 'events'), 'utf8');
    assert.equal(log.match(/"pid"/g)?.length, 2);
    const config = { servers: [{ id: 'legacy', languageId: 'json', command: './untrusted' }] };
    writeFileSync(f.configFile, JSON.stringify(config));
    await assert.rejects(f.call('approve', { trust: true, config }));
    assert.deepEqual(readdirSync(join(f.runtime, 'lsp-tmp')), []);
  }
  finally {
    await f.close();
  }
});
test('exited child is replaced and switching documents publishes the new URI', async () => {
  const f = setup(['exit-test']);
  try {
    await f.call('approve', { config: f.config, trust: true });
    writeFileSync(join(f.dir('exit-test'), 'exit'), '');
    const [failed] = await f.query();
    assert.equal(failed.status, 'error');
    assert.match(failed.error, /exited/);
    rmSync(join(f.dir('exit-test'), 'exit'));
    assert.equal((await f.query())[0].status, 'ok');
    writeFileSync(join(f.project, 'other.json'), '[]');
    const [next] = await f.call('diagnostics', { path: 'other.json', languageId: 'json' });
    assert.equal(next.uri, pathToFileURL(join(f.project, 'other.json')).href);
    assert.equal(next.diagnostics[0].message, 'current 2');
  }
  finally {
    await f.close();
  }
});

for (const action of ['revoke', 'close']) test(`${action} releases inherited pipes when the server exits first`, async t => {
  const f = setup(['orphan']);
  const directory = f.dir('orphan');
  let server: ChildProcess | undefined;
  let holdClose = true;
  let deliverClose: (() => void) | undefined;
  const emit = ChildProcess.prototype.emit;
  // Node/Windows versions differ in when inherited handles produce EOF. Hold only
  // the close notification for this real process; let exit, reads and writes run normally.
  t.mock.method(ChildProcess.prototype, 'emit', function(this:ChildProcess, event:string | symbol,...args:unknown[]) {
    if (this.spawnargs.includes(join(directory,'server.cjs'))) {
      if (event === 'exit') server = this;
      if (holdClose && event === 'close') {
        const timer = setTimeout(() => deliverClose?.(), 3600);
        deliverClose = () => {clearTimeout(timer);deliverClose=undefined;emit.call(this,event,...args);};
        return true;
      }
    }
    return emit.call(this,event,...args);
  });
  try {
    await f.call('approve', {config:f.config, trust:true});
    assert.equal((await f.query())[0].status, 'ok');
    writeFileSync(join(directory,'inherit-pipes'), '');
    const start = performance.now();
    if (action === 'close') await f.lsp.close();
    else await f.call('revoke');
    const elapsed = Math.round(performance.now() - start);
    assert.ok(server,'server actually exited');
    assert.ok(server.stdin?.destroyed && server.stdout?.destroyed && server.stderr?.destroyed, 'host released all three pipes');
    t.diagnostic(`teardown ${elapsed} ms`);
    assert.ok(elapsed < 2500, `teardown took ${elapsed} ms with inherited pipes`);
    assert.deepEqual(readdirSync(join(f.runtime,'lsp-tmp')), []);
  } finally {
    holdClose = false;
    deliverClose?.();
    const events = join(directory,'events');
    const records = existsSync(events) ? readFileSync(events,'utf8').trim().split('\n').map(line=>JSON.parse(line)) : [];
    writeFileSync(join(directory,'release'), '');
    try {
      for (const record of records.filter(e=>e.descendant)) {
        const running = () => {try {process.kill(record.descendant,0);return true;}catch{return false;}};
        const deadline = Date.now()+5500;
        while (running() && Date.now()<deadline) await new Promise(r=>setTimeout(r,25));
        assert.equal(running(),false,'fixture descendant exited');
      }
      assert.ok(records.some(e=>e.descendant),'fixture created a pipe holder');
    } finally {await f.close();}
  }
});
