// Opt-in, read-only renderer observations over the verified desktop trial's private CDP pipe.
import { setTimeout as delay } from 'node:timers/promises';

/** Allow Chromium's sub-millionth DPR rounding while retaining the measured value. */
function sameDpr(actual, expected) {
  return Number.isFinite(actual) && Number.isFinite(expected) && Math.abs(actual - expected) <= 1e-6;
}

/** Keep the original one-pixel allowance unless an exact boundary is required. */
function contains(parent, box, tolerance = 1) {
  return Boolean(parent && box && box.width > 0 && box.height > 0 && box.x >= parent.x - tolerance && box.y >= parent.y - tolerance &&
    box.x + box.width <= parent.x + parent.width + tolerance && box.y + box.height <= parent.y + parent.height + tolerance);
}

/** Only the parent's far edges are compared to Chromium's integer CSS viewport dimensions. */
function fitsFingerprintParent(viewport, parent) {
  return parent && parent.x >= 0 && parent.y >= 0 && parent.width > 0 && parent.height > 0 &&
    Math.round(parent.x + parent.width) <= viewport.width && Math.round(parent.y + parent.height) <= viewport.height;
}

/** Touching edges have no intersection, even for strict panel and fingerprint checks. */
function overlaps(a, b, tolerance = 1) {
  return a && b && Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x) > tolerance &&
    Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y) > tolerance;
}

/** Report measured defects without returning editable content, URLs or user-visible labels. */
export function viewIssues(view) {
  const issues = new Set();
  const viewport = { x: 0, y: 0, width: view.width, height: view.height };
  const { buttons, bar, editor, composer, badge, footer, toggle } = view;
  if (view.chatScroll?.scrollWidth > view.chatScroll?.clientWidth + 1) issues.add('chat-horizontal-overflow');
  if (view.scrollWidth > view.width + 1) issues.add('horizontal-overflow');
  if (!contains(viewport, composer) || !contains(composer, editor) || !contains(composer, bar) || !editor?.hit) issues.add('editor');
  if (!contains(viewport, toggle) || !toggle?.hit || view.panelOpen !== Boolean(view.panel)) issues.add('panel');
  if (view.panelOpen && (!contains(viewport, view.panel) || overlaps(view.panel, editor))) issues.add('panel-overlap');
  if (view.panelOpen && view.width >= 760 && view.width <= 960) {
    const scroll = view.chatScroll?.rect;
    if (!contains(viewport, scroll, 0) || overlaps(scroll, view.panel, 0)) issues.add('chat-panel-overlap');
  }
  const inHeader = view.width <= 960 && view.sidebarCollapsed === true && footer === null;
  const parent = inHeader ? view.header : footer;
  if (!badge?.hit || !fitsFingerprintParent(viewport, parent) || !contains(viewport, badge, 0) || !contains(parent, badge, 0) ||
      (inHeader && overlaps(badge, toggle, 0))) issues.add('fingerprint');
  for (const id of ['btn-composer-tools', 'chip-permission', 'chip-model', 'ctx-ring', 'btn-send']) {
    if (!buttons.some(button => button.id === id)) issues.add('missing-control');
  }
  if (view.inlineRoutes) {
    for (const id of ['chip-model','thinking-menu']) {
      if (buttons.filter(b => b.id === id && b.routeVisible && !b.iconOnly).length !== 1) issues.add('route-label');
    }
  }
  for (const [index, button] of buttons.entries()) {
    if (!contains(bar, button) || button.width < 24 || button.height < 24) issues.add('button-geometry');
    if (!button.hit) issues.add('button-hit');
    if (!button.labelled) issues.add('unlabelled');
    // Only the two measured selector labels may replace icons. Every other action
    // retains the original icon, accessibility, layout and hit-test requirements.
    const selector = view.inlineRoutes && button.routeVisible && ['chip-model','thinking-menu'].includes(button.id);
    if (!selector && button.han) issues.add('han-label');
    if (!selector && !button.iconOnly) issues.add('not-icon-only');
    if (Math.abs(button.y + button.height / 2 - buttons[0].y - buttons[0].height / 2) > 1) issues.add('wrapped');
    if (buttons.slice(0, index).some(other => overlaps(button, other))) issues.add('overlap');
  }
  for (const button of view.floating) {
    if (overlaps(button, editor) || overlaps(button, bar)) issues.add('floating-editor');
    if (!contains(viewport, button) || !button.hit) issues.add('floating-hit');
  }
  return [...issues];
}

/** Serialized into the one verified renderer. Never mutate the page or return user text. */
export function sampleWindow(origin, shortId) {
  const state = window.H?.state;
  const get = selector => document.querySelector(selector);
  const badge = get('#build-fingerprint');
  if (location.origin !== origin || location.pathname !== '/' || location.hash || location.search ||
      badge?.dataset.verified !== 'true' || badge.textContent !== shortId || document.readyState !== 'complete' ||
      state?.connected !== true || state.currentId !== null || state.convs?.size !== 0 || state.turns?.length !== 0 ||
      state.projects?.length !== 0 || state.recentProjects?.length !== 0) return { safe: false };
  /** Test the actual painted center, including the icon children of each button. */
  function box(node) {
    if (!node?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return null;
    const { x, y, width, height } = node.getBoundingClientRect();
    if (!width || !height) return null;
    return { x, y, width, height, hit: node.contains(document.elementFromPoint(x + width / 2, y + height / 2)) };
  }
  const rect = selector => box(get(selector));
  // A missing footer cannot establish an intentional collapse.
  const foot = get('.sidebar-foot'), header = get('.topbar');
  const sidebarCollapsed = get('#app')?.classList.contains('left-closed') === true &&
    get('#sidebar')?.checkVisibility() === false && foot?.checkVisibility() === false;
  const fingerprint = box(badge);
  if (fingerprint && (badge.hidden || badge.disabled || badge.getAttribute('aria-disabled') === 'true' ||
      !(sidebarCollapsed ? header : foot)?.contains(badge))) fingerprint.hit = false;
  const input = get('#input'), editor = get('#composer [contenteditable="true"]') ?? input;
  const value = editor === input ? input?.value : editor?.innerText;
  const draft = value === '' ? 'empty' : value === 'zhongwen' ? 'composing' : value === '中文' ? 'committed' : 'other';
  const allowed = ['btn-composer-tools', 'chip-model', 'thinking-menu', 'chip-permission', 'btn-prompt-draft',
    'btn-undo-prompt-draft', 'btn-prompt-optimize', 'btn-undo-prompt-optimize', 'ctx-ring', 'btn-send', 'btn-stop'];
  const buttons = [];
  for (const button of document.querySelectorAll('.composer-bar button')) {
    const geometry = box(button);
    if (!geometry) continue;
    const text = button.innerText.trim();
    const label = ['chip-model','thinking-menu'].includes(button.id) ? button.querySelector('.route-label') : null;
    const bounds = typeof label?.checkVisibility==='function' && box(label);
    const routeVisible = Boolean(bounds && bounds.width >= 10 && bounds.height >= 10 &&
      getComputedStyle(label).fontSize && parseFloat(getComputedStyle(label).fontSize) >= 11 &&
      label.innerText.trim() && text.includes(label.innerText.trim()));
    buttons.push({ ...geometry, routeVisible, id: allowed.includes(button.id) ? button.id : 'other',
      han: /\p{Script=Han}/u.test(text), iconOnly: !text && Boolean(button.querySelector('svg')),
      labelled: Boolean(button.getAttribute('aria-label') || button.getAttribute('title')) });
  }
  const floating = [...document.querySelectorAll('#to-bottom, #chat-view button:not(#composer button)')]
    .filter(button => button.id === 'to-bottom' || ['fixed', 'absolute'].includes(getComputedStyle(button).position))
    .map(box).filter(Boolean);
  const scroller = get('#chat-scroll');
  let chatScroll = null;
  if (scroller) {
    const { clientWidth, scrollWidth } = scroller;
    const overflowClasses = new Set();
    if (scrollWidth > clientWidth + 1) {
      const left = scroller.getBoundingClientRect().x + scroller.clientLeft - scroller.scrollLeft;
      const safe = new Set(['chat-inner', 'empty', 'empty-mark', 'empty-project', 'empty-hint', 'suggest',
        'suggest-item', 'btn', 'link-btn', 'welcome', 'welcome-actions', 'welcome-card', 'welcome-title', 'empty-actions']);
      for (const child of scroller.querySelectorAll('*')) {
        const box = child.getBoundingClientRect();
        if (!box.width || (box.x >= left - 1 && box.x + box.width <= left + clientWidth + 1)) continue;
        for (const name of child.classList) if (safe.has(name)) overflowClasses.add(name);
      }
    }
    chatScroll = { rect: box(scroller), clientWidth, scrollWidth, overflowClasses: [...overflowClasses] };
  }
  let settings = null;
  const dialog = get('dialog.settings[open]');
  if (dialog) {
    const titles = ['通用', '子代理', '监督策略', '钩子', '机器人'];
    const tabs = [...dialog.querySelectorAll('.set-nav-item')];
    const content = dialog.querySelector('.set-content');
    const selected = titles.indexOf(dialog.querySelector('.set-nav-item.active')?.textContent);
    // Check only fixed operator guidance. Never copy channel configuration, identifiers or form values.
    const has = (...parts) => parts.every(text => content?.innerText.includes(text));
    const checks = [
      { general: has('外观') },
      { roles: has('选角色与配模型', '角色固定模型优先，其次是手动配置',
          'Auto 按子代理能力和任务匹配模型', '手动模式沿用父会话或宿主默认', '@subagent:implement', '@subagent:test-writer'),
        delegation: has('子代理如何运行', '不能直接查看主对话历史'), catalog: Boolean(content?.querySelector('.agent-row')) },
      { tiers: has('全局策略', 'T1 探索、T2 写入、T3 核验', '每个子任务最多升一档'),
        limits: has('会话 Token 预算', '白名单', '费用上限'), loaded: Boolean(content?.querySelector('form button[type=submit]')) },
      { authority: has('内置保护', '最近结果仅取当前会话可核实的记录', '用户钩子'),
        protections: content?.querySelectorAll('.operator-protections > li').length >= 6 &&
          has('完工声明检查', '完成前验证', '工具循环与熔断', '子代理停机补证', '操作权限', '学习反问') },
      { access: has('群聊只读', '配对和渠道名单检查', '只读权限处理'), channels: has('飞书', 'Telegram', '机器人已关闭'),
        loaded: Boolean(content?.querySelector('[aria-label="启用机器人"]')) && !has('助手设置读取失败') },
    ][selected];
    settings = { page: selected, hooksNeedsPost: Boolean(state.selectedProject), checks, rect: box(dialog), ready: selected >= 0 &&
      content?.querySelector('.set-head h2')?.textContent === titles[selected] && !content.querySelector('.loading'),
      overflow: !content || content.scrollWidth > content.clientWidth + 1 || dialog.scrollWidth > dialog.clientWidth + 1,
      tabs: titles.map(title => box(tabs.find(tab => tab.textContent === title))),
      close: box(dialog.querySelector('button[aria-label="关闭设置"]')) };
  }
  return { safe: true, inlineRoutes: Boolean(document.documentElement.dataset?.presentation), chatScroll, width: innerWidth, height: innerHeight, dpr: devicePixelRatio, scrollWidth: document.documentElement.scrollWidth,
    panelOpen: get('#btn-toggle-right')?.getAttribute('aria-expanded') === 'true', panel: rect('#panel'),
    toggle: rect('#btn-toggle-right'), settingsButton: rect('#btn-settings'), settings,
    composer: rect('#composer'), editor: box(editor), focused: document.activeElement === editor,
    draft, bar: rect('.composer-bar'), buttons, floating, narrow: innerWidth <= 960, sidebarCollapsed, badge: fingerprint,
    footer: box(foot), header: box(header), toasts: get('#toasts')?.childElementCount ? rect('#toasts') : null };
}

/** Keep the authenticated trial alive for human input without recording drafts or reading the clipboard. */
export async function holdViews({ seconds, pid, notify, check, inspect, clock = () => performance.now(), pause = delay }) {
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 120 || !Number.isSafeInteger(pid) || pid <= 0) throw Error('invalid trial hold');
  const deadline = clock() + seconds * 1000;
  check();
  if (!await inspect()) throw Error('manual trial disconnected');
  notify({ phase: 'manual-input', pid, seconds });
  while (clock() < deadline) {
    await pause(Math.max(0, Math.min(150, deadline - clock())));
    check();
    if (!await inspect()) throw Error('manual trial disconnected');
    check();
  }
}

/** Exercise only the already authenticated page. No navigation, injected events, clipboard or submit actions. */
export async function measureViews(options) {
  const started = performance.now();
  let state = { phase: 'desktop-views', stage: 'identity', width: null, open: null, scale: null };
  /** Keep only known phases, geometry and the renderer's fixed class allowlist. */
  function step(stage, changes = {}) {
    state = { ...state, ...changes, stage };
    options.progress?.({ ...state, elapsedMs: Math.round(performance.now() - started) });
  }
  /** Record the last observed dimensions even when a stabilization loop times out. */
  function observe(view) {
    state.lastWidth = view.width;
    state.lastHeight = view.height;
    state.dpr = view.dpr;
    state.actualOpen = view.panelOpen;
    state.chatScroll = view.chatScroll;
    state.toastPresent = Boolean(view.toasts);
  }
  try {
    return await runViews(options, step, observe);
  } catch (error) {
    const failure = [
      [/DevTools rejected/, 'cdp-rejected'], [/timeout/, 'timeout'], [/toast/, 'toast'], [/did not settle/, 'unstable'],
      [/screenshot.*changed/, 'capture-race'], [/screenshot/, 'screenshot'], [/console/, 'console'],
      [/blocked/, 'network'], [/window|resize/, 'window'], [/missing desktop hit/, 'hit'],
      [/unsafe|draft/, 'identity'], [/pipe closed|exited/, 'disconnect'],
    ].find(([pattern]) => pattern.test(error.message))?.[1] ?? 'other';
    step(state.stage, { failure });
    throw error;
  }
}

/** Execute the fixed views, keeping the last failing operation distinct from cleanup. */
async function runViews({ send, browser, origin, shortId, check, save, nativeResize, pause = delay }, step, observe) {
  const expression = '(' + sampleWindow.toString() + ')(' + JSON.stringify(origin) + ',' + JSON.stringify(shortId) + ')';
  const frames = [], settings = [];
  const deadline = performance.now() + 150000;
  const interval = 120, toastBudget = 8000;
  let startupToast;
  /** A tripwire from the existing network/console monitor cancels the next action immediately. */
  function guard() {
    check();
    if (performance.now() > deadline) throw Error('desktop views timeout');
  }
  /** The scope check is part of the very same evaluation as the measured geometry. */
  async function sample(draft = 'empty') {
    guard();
    const result = await send('Runtime.evaluate', { expression, returnByValue: true });
    guard();
    const view = result.result?.value;
    if (result.exceptionDetails || view?.safe !== true) throw Error('unsafe desktop view');
    observe(view);
    if (view.draft !== draft) throw Error('unexpected trial draft');
    if (view.toasts && (!view.header || !view.composer ||
        !contains({ x: 0, y: 0, width: view.width, height: view.height }, view.toasts, 0) ||
        overlaps(view.toasts, view.header, 0) || overlaps(view.toasts, view.composer, 0))) throw Error('desktop toast overlap');
    return view;
  }
  /** Wait through window resizes, panel transitions, and asynchronous settings builders. */
  async function stable(ready, toastTimeout) {
    let previous, count = 0;
    const attempts = toastTimeout ? Math.floor(toastBudget / interval) + 1 : 34;
    for (let attempt = 0; attempt < attempts; attempt++) {
      const view = toastTimeout ? await Promise.race([sample(), toastTimeout]) : await sample();
      const key = JSON.stringify(view);
      count = ready(view) && key === previous ? count + 1 : 0;
      if (count >= 3) return view;
      previous = key;
      if (!toastTimeout) await pause(interval);
      else if (attempt + 1 < attempts) await Promise.race([pause(interval), toastTimeout]);
    }
    throw Error(toastTimeout ? 'desktop toast timeout' : 'desktop view did not settle');
  }
  /** Observe the untouched native window until the startup notice expires and four clean samples agree. */
  async function waitForStartupToast(native) {
    const started = performance.now(), before = Boolean(native.toasts);
    startupToast = { before, after: before, samples: 1, elapsedMs: 0 };
    step('startup-toast', { startupToast: { ...startupToast } });
    if (!before) return native;
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('desktop toast timeout')), Math.min(toastBudget, deadline - started));
    });
    try {
      return await stable(view => {
        startupToast.samples++;
        startupToast.after = Boolean(view.toasts);
        return !view.toasts && view.width === native.width && view.height === native.height &&
          sameDpr(view.dpr, native.dpr) && view.panelOpen === native.panelOpen;
      }, timeout);
    } finally {
      clearTimeout(timer);
      startupToast.elapsedMs = Math.round(performance.now() - started);
      step('startup-toast', { startupToast: { ...startupToast } });
    }
  }
  /** Only use the measured center of an unobscured control. */
  async function click(box) {
    if (!box?.hit || !Number.isFinite(box.x + box.y) || !(box.width > 0 && box.height > 0)) throw Error('missing desktop hit');
    for (const type of ['mousePressed', 'mouseReleased']) {
      guard();
      await send('Input.dispatchMouseEvent', { type, x: box.x + box.width / 2, y: box.y + box.height / 2,
        button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 });
    }
  }
  /** Race-check every frame before handing the original bytes to the trial's existing PNG validator. */
  async function screenshot(name, before) {
    guard();
    step('capture', { frame: name });
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    if (JSON.stringify(await sample()) !== JSON.stringify(before)) throw Error('desktop view changed during screenshot');
    const image = save('view-' + name + '.png', data, before);
    step('saved');
    return image;
  }

  await sample();
  const { targetInfo } = await send('Target.getTargetInfo');
  if (targetInfo?.type !== 'page' || !targetInfo.targetId || targetInfo.url !== origin + '/') throw Error('unsafe desktop target');
  let windowId, resizeMode = 'cdp';
  /** Resize the actual owned window first. Overrides never substitute for a refused resize. */
  async function resize(width) {
    guard();
    step('resize', { width, open: null, scale: null, frame: null });
    if (resizeMode === 'cdp') {
      try {
        if (windowId === undefined) {
          const result = await browser('Browser.getWindowForTarget', { targetId: targetInfo.targetId });
          if (!Number.isSafeInteger(result.windowId) || !result.bounds) throw Error('unknown trial window');
          windowId = result.windowId;
          if (result.bounds.windowState !== 'normal') await browser('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
        }
        await browser('Browser.setWindowBounds', { windowId, bounds: { width, height: 820 } });
        const actual = await browser('Browser.getWindowBounds', { windowId });
        if (actual.bounds?.width !== width || actual.bounds.windowState !== 'normal') throw Error('trial window width mismatch');
      } catch (error) {
        if (!nativeResize || !/^DevTools rejected Browser\.(getWindowForTarget|getWindowBounds|setWindowBounds)$/.test(error.message)) throw error;
        resizeMode = 'owned-win32';
      }
    }
    if (resizeMode === 'owned-win32') {
      await sample();
      const actual = await nativeResize(width);
      if (actual.width !== width) throw Error('native trial width mismatch');
    }
    return stable(v => v.width <= width + 2 && v.width >= width - 64);
  }
  for (const width of [1280, 880]) {
    let native = await resize(width);
    if (width === 1280) native = await waitForStartupToast(native);
    for (const open of [true, false]) {
      step('panel', { open, scale: null, frame: null, nativeDpr: native.dpr });
      if (native.panelOpen !== open) await click(native.toggle);
      native = await stable(v => v.panelOpen === open && Boolean(v.panel) === open);
      const name = width + (open ? '-expanded' : '-collapsed');
      try {
        for (const scale of [null, 1, 1.25, 1.5, 2]) {
          guard();
          step('metrics', { scale, frame: null, dpiSource: scale === null ? 'native' : 'emulated' });
          if (scale) await send('Emulation.setDeviceMetricsOverride', {
            width: native.width, height: native.height, deviceScaleFactor: scale, mobile: false,
          });
          step('settle');
          const view = scale ? await stable(v => sameDpr(v.dpr, scale) && v.width === native.width && v.height === native.height &&
            v.panelOpen === open && Boolean(v.panel) === open) : native;
          const issues = viewIssues(view);
          if (view.toasts) throw Error('unexpected desktop toast before screenshot');
          frames.push({ windowWidth: width, resize: resizeMode, nativeDpr: native.dpr, simulatedDpi: scale,
            dpiSource: scale === null ? 'native' : 'emulated', matchesNativeDpr: sameDpr(view.dpr, native.dpr), layout: view, issues,
            screenshot: await screenshot(name + (scale ? '-dpi' + scale * 100 : '-native'), view) });
        }
      } finally {
        await send('Emulation.clearDeviceMetricsOverride');
      }
      step('restore', { scale: null, frame: null, dpiSource: 'native' });
      native = await stable(v => sameDpr(v.dpr, native.dpr) && v.width === native.width && v.panelOpen === open);
    }
  }

  // Only these four local builders render from bootstrap data without mutating settings or requesting a model.
  const wide = await resize(1280);
  step('settings-general', { open: false });
  await click(wide.settingsButton);
  const pages = ['agents', 'supervisor', 'hooks', 'bot'];
  let dialog = (await stable(v => v.settings?.page === 0 && v.settings.ready)).settings;
  for (const [index, page] of pages.entries()) {
    step('settings-' + page, { frame: null });
    if (page === 'hooks' && dialog.hooksNeedsPost) {
      settings.push({ page, ok: false, skipped: 'requires hooks/inspect POST' });
      continue;
    }
    await click(dialog.tabs[index + 1]);
    const view = await stable(v => v.settings?.page === index + 1 && v.settings.ready);
    dialog = view.settings;
    const ok = Object.keys(dialog.checks).length > 0 && Object.values(dialog.checks).every(value => value === true) && !dialog.overflow && view.scrollWidth <= view.width + 1 &&
      contains({ x: 0, y: 0, width: view.width, height: view.height }, dialog.rect);
    settings.push({ page, ok, checks: dialog.checks, rect: dialog.rect, overflow: dialog.overflow, screenshot: await screenshot('settings-' + page, view) });
  }
  step('settings-close', { frame: null });
  await click(dialog.close);
  const closed = await stable(v => !v.settings);
  step('composition');
  await click(closed.editor);
  if (!(await sample()).focused) throw Error('composition focus failed');
  await send('Input.imeSetComposition', { text: 'zhongwen', selectionStart: 8, selectionEnd: 8 });
  if (!(await sample('composing')).focused) throw Error('composition focus changed');
  await send('Input.insertText', { text: '中文' });
  if (!(await sample('committed')).focused) throw Error('composition commit failed');
  // Select and delete only the two known probe characters. Never use Enter, copy, cut, or paste.
  for (const [key, code, windowsVirtualKeyCode, modifiers] of [['a', 'KeyA', 65, 2], ['Backspace', 'Backspace', 8, 0]]) {
    if (!(await sample('committed')).focused) throw Error('composition target changed');
    for (const type of ['rawKeyDown', 'keyUp']) {
      guard();
      await send('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode, modifiers });
    }
  }
  await stable(v => !v.settings && !v.panelOpen);
  step('complete');
  return { frames, settings, startupToast, ime: { type: 'chromium-composition', committed: true, cleared: true, sent: false },
    ok: frames.every(frame => !frame.issues.length) && settings.every(page => page.ok) };
}
