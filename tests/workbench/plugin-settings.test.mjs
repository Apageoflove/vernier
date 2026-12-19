// Verify plugin and hook trust through the deployed workspace entry point.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { createRequire } from 'node:module';

const file = fileURLToPath(import.meta.url);
const workbench = new URL('../../workbench/', import.meta.url);
const run = promisify(execFile);
const read = name => readFile(new URL(name, workbench), 'utf8');

/** Run the market and Hooks against the shipped Svelte workspace in a hidden, isolated renderer. */
async function runRenderer() {
  const { app, BrowserWindow } = createRequire(import.meta.url)('electron');
  try {
    app.setPath('userData', process.env.HARNESS_MARKET_TEST_PROFILE);
    await app.whenReady();
    const window = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
    window.webContents.on('console-message',(details)=>{if(details.level==='error')console.error(details.message.slice(0,240));});
    const html = (await read('index.html')).replace(/<(?:script|link)\b[^>]*>(?:<\/script>)?/g, '');
    // Grant the editor its real origin-bound sessionStorage without exposing any file path.
    const server = createServer((request, res) => {
      if (request.url !== '/') {res.writeHead(204);res.end();return;}
      res.setHeader('Content-Type','text/html; charset=utf-8');
      res.end(html);
    });
    await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
    const origin='http://127.0.0.1:'+server.address().port;
    window.webContents.session.webRequest.onBeforeRequest((details,callback)=>callback({cancel:new URL(details.url).origin!==origin}));
    await window.loadURL(origin+'/');
    for (const name of ['app.css', 'tokens.css', 'automation.css', 'plugins.css', 'workspace.css']) {
      await window.webContents.insertCSS(await read(name));
    }
    // Preserve the renderer's assertion location across the Electron IPC boundary.
    const evaluate = async fn => {
      const {value, problem} = await window.webContents.executeJavaScript(
        `Promise.resolve().then(${fn}).then(value=>({value}),err=>({problem:String(err.stack)}))`);
      if (problem) throw Error(problem);
      return value;
    };
    await evaluate(() => {
      const row = (id, title, source, more = {}) => ({ id, title, source, detail: source, description: source, fields: [],
        installed: false, enabled: false, missing: [], configured: [], toolNames: [], disabledTools: [], ...more });
      const godot = row('godot', 'Godot', 'MCP', { installed: true, enabled: true,
        fields: [{ key: 'url', label: '连接地址' }], configured: ['url'] });
      const imported = row('imported', '测试清单', 'codex 本地清单', { installed: true, enabled: true });
      const rows = [godot, row('gmail', 'Gmail', 'Google REST')];
      const project = 'F:\\sample-project';
      const hooks = { config: { version: 1, hooks: { Stop: [{ matcher: '*', hooks: [{ type: 'builtin', name: 'ledger-gate', enabled: false, timeout: 2, extra: 'preserved' }] }] } },
        events: ['SessionStart', 'PreToolUse', 'Stop'], recentRuns: [] };
      window.requests = [];
      window.H = {
        fmt: {}, state: { settings: {}, currentId: null, models: [], agents: [], turns: [], draft: {}, convs: new Map(), selectedProject: project },
        shortcuts: {}, current: () => null, running: () => false, project: () => project, layout: {}, composer: { focus() {} }, toast: text => { window.lastToast = text; },
        automation: { showChat() { H.plugins?.hide(); document.getElementById('chat-view').hidden = false; } },
        api: {
          plugins: async () => rows,
          miniApps: async () => [],
          plugin: async (action, payload) => {
            requests.push({ action, payload });
            if (action === 'inspect') return { plugin: imported, hash: 'reviewed' };
            if (action === 'import') rows.push(imported);
            if (action === 'test') { godot.toolNames = ['scene']; return { tools: [{ name: 'scene' }] }; }
            if (payload.disabledTools) godot.disabledTools = payload.disabledTools;
            return rows;
          },
          skillSettings: async (action, payload) => {
            requests.push({ action, payload });
            if (action === 'hooks/inspect') return { config: { hooks: {} }, trusted: false };
            if (action === 'hooks/save' && !payload.project) hooks.config = payload.config;
            return hooks;
          },
        },
      };
    });
    for (const name of ['ui.js', 'workspace.js']) {
      const body=await read(name);
      await window.webContents.executeJavaScript(body);
    }
    const result = await evaluate(async () => {
      const $ = (selector, scope = document) => scope.querySelector(selector);
      const click = (label, scope) => [...(scope || document).querySelectorAll('button')].find(el => el.textContent === label).click();
      const assign = (el, value, type = 'input') => { el.value = value; el.dispatchEvent(new Event(type, { bubbles: true })); };
      const next = () => new Promise(resolve => setTimeout(resolve, 20));
      H.settings.init();
      $('#btn-plugins').click();
      await next();
      const main = !$('#plugins-view').hidden && $('#chat-view').hidden && !H.settings.isOpen();
      assign($('input[aria-label="搜索插件"]'), 'google gmail'); await next();
      const search = [...document.querySelectorAll('.market-card:not([hidden]) strong')].map(el => el.textContent);
      assign($('input[aria-label="搜索插件"]'), ''); await next();
      assign($('select[aria-label="插件分类"]'), '开发与桌面', 'change'); await next();
      const category = [...document.querySelectorAll('.market-card:not([hidden]) strong')].map(el => el.textContent);
      const godot = () => $('.market-card:not([hidden])');
      $('summary', godot()).click();
      assign($('select', godot()), 'http', 'change'); await next();
      assign($('input[type=url]', godot()), 'https://example.invalid/mcp'); await next();
      click('保存配置', godot());
      await next();
      const rejected = $('.market-notice').textContent;
      assign($('select', godot()), 'stdio', 'change'); await next();
      assign($('input[placeholder="可执行程序的绝对路径"]', godot()), 'F:\\dev tools\\mcp.exe'); await next();
      assign($('textarea', godot()), '--label=with space\n--flag'); await next();
      click('保存配置', godot());
      await next();
      assign($('select', godot()), 'advanced', 'change'); await next();
      assign($('.market-config > label:not([hidden]) textarea', godot()), '["F:\\\\dev tools\\\\mcp.exe",""]'); await next();
      click('保存配置', godot());
      await next();
      click('发现工具', godot());
      await next();
      click('停用 scene', godot());
      await next();
      $('.market-import > summary').click();
      assign($('input[placeholder="插件目录绝对路径"]'), 'F:\\fixture'); await next();
      click('审阅清单');
      await next();
      assign($('input[placeholder="插件目录绝对路径"]'), 'F:\\changed'); await next();
      const stale = !$('.market-preview button');
      click('审阅清单');
      await next();
      click('信任并导入该 MCP');
      await next();
      click('返回对话');
      const back = $('#plugins-view').hidden && !$('#chat-view').hidden;
      H.settings.open('hooks');
      await next();
      const builtinDisabled = !$('.hook-row input[type=checkbox]').checked;
      click('添加钩子组');
      await next();
      assign($('.hook-row input[placeholder^="脚本绝对路径"]'), 'F:\\hook fixtures\\check.mjs'); await next();
      click('编辑高级 JSON');
      await next();
      const textarea = $('.settings textarea');
      const config = JSON.parse(textarea.value);
      config.hooks.SessionStart[0].hooks[0].timeout = 10;
      assign(textarea, JSON.stringify(config)); await next();
      click('返回表单');
      await next();
      click('信任并保存');
      await next();
      click('信任此配置与脚本');
      await next();
      return { main, search, category, rejected, stale, back, builtinDisabled, requests };
    });
    assert.equal(result.main, true);
    assert.deepEqual(result.search, ['Gmail']);
    assert.deepEqual(result.category, ['Godot']);
    assert.match(result.rejected, /回环/);
    assert.equal(result.stale, true);
    assert.equal(result.back, true);
    assert.equal(result.builtinDisabled, true);
    const find = action => result.requests.filter(call => call.action === action).map(call => call.payload);
    assert.deepEqual(find('configure'), [
      { id: 'godot', config: { url: JSON.stringify(['F:\\dev tools\\mcp.exe', '--label=with space', '--flag']) } },
      { id: 'godot', config: { url: JSON.stringify(['F:\\dev tools\\mcp.exe', '']) } },
      { id: 'godot', disabledTools: ['scene'] },
    ]);
    assert.deepEqual(find('import'), [{ path: 'F:\\changed', hash: 'reviewed', trust: true }]);
    assert.deepEqual(find('hooks/save'), [
      { config: { version: 1, hooks: { Stop: [{ matcher: '*', hooks: [{ type: 'builtin', name: 'ledger-gate', enabled: false, timeout: 2, extra: 'preserved' }] }],
        SessionStart: [{ hooks: [{ type: 'command', command: 'node "F:\\hook fixtures\\check.mjs"', timeout: 10 }] }] } }, trust: true },
      { project: 'F:\\sample-project', config: { hooks: {} }, trust: true },
    ]);
    server.close();
    app.exit(0);
  } catch (error) {
    console.error(error);
    app.exit(1);
  }
}

if (process.versions.electron) void runRenderer();
else {
  test('market and Hooks forms preserve trust gates and configured data in Electron', async t => {
    // A linked checkout can share the pinned binary without installing a second Electron tree.
    let electron = process.env.HARNESS_TEST_ELECTRON;
    if (electron) assert.ok(isAbsolute(electron), 'Expected an absolute Electron test executable');
    electron ||= (await import('../../desktop/node_modules/electron/index.js')).default;
    const profile = await mkdtemp(join(tmpdir(), 'workbench-market-test-'));
    t.after(() => rm(profile, { recursive: true, force: true, maxRetries: 2 }));
    const env = { ...process.env, HOME: profile, USERPROFILE: profile, APPDATA: profile, LOCALAPPDATA: profile,
      TEMP: profile, TMP: profile, TMPDIR: profile, HARNESS_MARKET_TEST_PROFILE: profile };
    delete env.ELECTRON_RUN_AS_NODE;
    await run(electron, ['--disable-gpu', '--disable-background-networking', '--disable-breakpad',
      '--user-data-dir=' + profile, '--disk-cache-dir=' + join(profile, 'cache'), file], { env, windowsHide: true, timeout: 20000 });
  });
}
