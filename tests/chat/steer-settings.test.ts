/**
 * Phase D / D4 (part): two `steer.*` settings the plan asks for (方案 v3 §3.7) that were hard-coded.
 *
 *   steer.pendingApproval   "cancel" | "keep"    default "cancel"  (unchanged behaviour)
 *   composer.whileRunning   "steer" | "queue"    default "steer"   (unchanged behaviour)
 *
 * Contract:
 *   - `steer.pendingApproval` is read through `steerSettings()` like the other steer settings; `cancel` voids a
 *     still-pending approval before the steer is handed over (the action cannot be approved between the steer
 *     and its delivery); `keep` leaves the approval clickable and reports the voided list as empty.
 *   - `composer.whileRunning` decides the DEFAULT delivery mode of the composer while a turn runs; the
 *     operator can still switch it per send, and the value never leaks into a non-running send.
 *   - Both default to today's behaviour, so an unconfigured product behaves exactly as before.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { defaultSettings, loadSettings } from '../../src/chat/store.ts';
import type { ChatSettings } from '../../src/chat/types.ts';
import { browser, bundle, settingsView } from '../workbench/next-retrieve-fixture.mjs';
import { tmpRoot } from '../helpers/platform.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const GATEWAY_KEYS = ['preempt', 'preemptDebounceMs', 'preemptTimeoutMs', 'pendingApproval'] as const;

test('D4-01 defaultSettings ships steer.pendingApproval=cancel and composer.whileRunning=steer', () => {
  const settings = defaultSettings();
  assert.equal(settings.steer?.pendingApproval, 'cancel', 'the released default (void a pending approval) is preserved');
  assert.equal(settings.composer?.whileRunning, 'steer', 'the released default (Enter steers) is preserved');
});

test('D4-02 settings round-trip both keys, refuse unknown values, keep the defaults', () => {
  const dir = mkdtempSync(join(tmpRoot, 'steer-settings-'));
  try {
    const runtime = join(dir, 'rt');
    const settings = loadSettings(runtime);
    const saved = settings.update({ steer: { preempt: 'auto', preemptDebounceMs: 400, pendingApproval: 'keep' }, composer: { whileRunning: 'queue' } } as Partial<ChatSettings>);
    assert.equal(saved.steer?.pendingApproval, 'keep');
    assert.equal(saved.composer?.whileRunning, 'queue');
    const reloaded = loadSettings(runtime).get();
    assert.equal(reloaded.steer?.pendingApproval, 'keep', 'persisted across a reload');
    assert.equal(reloaded.composer?.whileRunning, 'queue', 'persisted across a reload');

    // An unknown value is refused, not stored: the previous value stays.
    const bad = settings.update({ steer: { preempt: 'auto', preemptDebounceMs: 400, pendingApproval: 'maybe' } } as unknown as Partial<ChatSettings>);
    assert.equal(bad.steer?.pendingApproval, 'keep', 'an unknown pendingApproval is refused');
    const bad2 = settings.update({ composer: { whileRunning: 'sideways' } } as unknown as Partial<ChatSettings>);
    assert.equal(bad2.composer?.whileRunning, 'queue', 'an unknown whileRunning is refused');
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 }); }
});

test('D4-03 steerSettings() reads pendingApproval through the settings, not a constant', () => {
  const engine = readFileSync(new URL('../../src/chat/engine.ts', import.meta.url), 'utf8');
  const fn = /function steerSettings\(\) \{[\s\S]*?\n  \}/u.exec(engine)?.[0] ?? '';
  assert.ok(fn, 'steerSettings() exists');
  assert.match(fn, /pendingApproval: settings\?\.pendingApproval \?\? 'cancel'/u,
    'pendingApproval comes from settings with the released default');
  // The voiding call site must consult it.
  const callSite = /const voided = [^\n]*voidPendingApprovals/u.exec(engine)?.[0] ?? '';
  assert.ok(callSite, 'the void call site exists');
  assert.match(callSite, /steerSettings\(\)\.pendingApproval/u, 'the void decision reads the setting');
});

test('D4-04 steerSettings() keeps the other three keys unchanged', () => {
  const engine = readFileSync(new URL('../../src/chat/engine.ts', import.meta.url), 'utf8');
  const fn = /function steerSettings\(\) \{[\s\S]*?\n  \}/u.exec(engine)?.[0] ?? '';
  for (const key of GATEWAY_KEYS) assert.ok(fn.includes(key), `steerSettings still exposes ${key}`);
  assert.match(fn, /preempt: settings\?\.preempt \?\? 'auto'/u);
  assert.match(fn, /debounceMs: settings\?\.preemptDebounceMs \?\? 400/u);
  assert.match(fn, /timeoutMs: settings\?\.preemptTimeoutMs \?\? 500/u);
});

test('D4-05 the composer default delivery comes from the setting and stays per-send switchable', async t => {
  const js = await bundle("import {installComposer} from './composer-main.ts'; installComposer(window.H);");
  for (const [setting, initial, alternate] of [['queue','followUp','steer'], ['steer','steer','followUp'], [undefined,'steer','followUp']]) {
    const {w, d} = browser(t, '<main id="center"><div id="chat-view"><div id="chat"></div><div id="send-queue"></div><div id="turn-scope-status"></div><div id="read-only-notice"></div><div id="composer-wrap"><form id="composer"><textarea id="input"></textarea></form></div></div></main>');
    const modes: unknown[] = [];
    let running = true;
    const host = {
      state: {currentId:'c', turns:[], draft:{}, convs:new Map(), models:[], settings:{composer:{whileRunning:setting}}},
      current:()=>({id:'c',origin:'user'}), project:()=>'', running:()=>running,
      icon:()=>d.createElement('i'), fmt:{base:String,num:String}, api:{skillSettings:async()=>({selected:[]})},
      actions:{send: async (_text:string, _files:unknown, mode:unknown) => {modes.push(mode);}},
      toast(message:string, level:string){assert.notEqual(level,'error',message);}, place(){}, pushLayer(){return ()=>{};}
    };
    Object.assign(w,{H:host});
    w.eval(js);
    const H: typeof host & {composer?: {init():void;setText(text:string):void;sync():void}} = host;
    const composer = H.composer;
    assert.ok(composer, 'the composer installer exposes its commands');
    composer.init();
    const send = async () => {
      composer.setText('hello');
      const input = d.querySelector<HTMLTextAreaElement>('#input');
      assert.ok(input);
      input.dispatchEvent(new w.KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
      await new Promise(resolve=>setImmediate(resolve));
    };
    const selected = d.querySelector<HTMLButtonElement>('[data-delivery][aria-pressed=true]');
    assert.ok(selected);
    assert.equal(selected.dataset.delivery,initial);
    await send();
    const switcher = d.querySelector<HTMLButtonElement>('[data-delivery="'+alternate+'"]');
    assert.ok(switcher);
    switcher.click();
    await send();
    running = false;
    composer.sync();
    await send();
    assert.deepEqual(modes, [initial, alternate, undefined]);
  }
});

test('D4-06 HTTP validates both keys with the same closed lists', () => {
  const http = readFileSync(new URL('../../src/chat/http.ts', import.meta.url), 'utf8');
  // The `only()` whitelist decides whether a key may be sent at all; without `steer` / `composer` here the
  // route answers 400 and the setting is unreachable.
  const allowed = /function settingsPatch\([\s\S]*?only\(body, \[([^\]]*)\]/u.exec(http)?.[1] ?? '';
  assert.ok(allowed, 'settingsPatch has an only() whitelist');
  assert.match(allowed, /'steer'/u, 'the settings route accepts steer');
  assert.match(allowed, /'composer'/u, 'the settings route accepts composer');
  // Each value must go through oneOf with its own closed list. Anchored on the setting name, because a bare
  // `['steer', 'queue']` also exists for the message `mode` field and would mask a cast here.
  assert.match(http, /pendingApproval = oneOf\(s\.pendingApproval, 'steer\.pendingApproval', \['cancel', 'keep'\] as const\)/u,
    'steer.pendingApproval is validated against a closed list');
  assert.match(http, /whileRunning: oneOf\(c\.whileRunning, 'composer\.whileRunning', \['steer', 'queue'\] as const\)/u,
    'composer.whileRunning is validated against a closed list');
});

test('D4-08 the settings page exposes both keys and saves them through the settings route', async t => {
  for (const stored of [false,true]) {
    const settings = stored ? {composer:{whileRunning:'queue'}, steer:{pendingApproval:'keep'}} : {};
    const {find,calls,tick} = await settingsView(t, 'SettingsGeneral', {settings});
    for (const [label,key,field,values] of [
      ['运行中发送','composer','whileRunning',['steer','queue']],
      ['引导时待批的操作','steer','pendingApproval',['cancel','keep']],
    ] as const) {
      const group = find('[role=radiogroup][aria-label="'+label+'"]');
      assert.ok(group,label);
      const options = [...group.querySelectorAll<HTMLButtonElement>('[role=radio]')];
      assert.equal(options.length,2);
      assert.ok(options.every(button => button.textContent.trim()));
      assert.equal(options[Number(stored)].getAttribute('aria-checked'),'true');
      const next = Number(!stored);
      options[next].click();
      await tick();
      const latest = calls.at(-1);
      assert.ok(latest);
      assert.deepEqual(structuredClone(latest.patch), {[key]:{[field]:values[next]}});
      assert.equal(options[next].getAttribute('aria-checked'),'true');
      assert.equal(options[Number(stored)].getAttribute('aria-checked'),'false');
    }
    assert.equal(calls.length,2);
  }
});
