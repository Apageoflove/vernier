/* DOM, icon, format and overlay helpers shared by the workbench scripts. */
(() => {
  'use strict';
  const H = window.H;
  const SVG = 'http://www.w3.org/2000/svg';

  /** Read Markdown as plain title text without creating markup or touching the stored title. */
  H.displayTitle = (title, fallback = '新对话') => {
    if (typeof title !== 'string' || !title) return fallback;
    title = title.slice(0, 512).replace(/[\uD800-\uDBFF]$/, '');
    if (!window.marked?.lexer || !/[#*_[\]~`>\n]|^\s*([-+] |\d+\. )/.test(title)) return title;
    /** Join inline tokens without adding spaces inside emphasized words. */
    function plain(token) {
      if (token.type === 'space' || token.type === 'br') return ' ';
      if (token.items) return token.items.map(plain).join(' ');
      if (token.tokens) return token.tokens.map(plain).join('');
      // A generated title can end before the closing emphasis delimiter. Leave code tokens intact.
      const text = token.text || '';
      return token.type === 'text' ? text.replace(/(^|[\s（(【“「：，、])\*{2,3}(?=[\p{L}\p{N}])/gu, '$1') : text;
    }
    try {
      return window.marked.lexer(title).map(plain).join(' ').replace(/\s+/g, ' ').trim() || title;
    } catch { return title; }
  };

  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    if (props) {
      for (const k of Object.keys(props)) {
        const v = props[k];
        if (v === null || v === undefined || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = v;
        else if (k === 'dataset') Object.assign(el.dataset, v);
        else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
        else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'hidden' || k === 'selected') el[k] = v;
        else el.setAttribute(k, v === true ? '' : String(v));
      }
    }
    add(el, kids);
    return el;
  }
  function add(el, kids) {
    for (const c of kids) {
      if (c === null || c === undefined || c === false) continue;
      if (Array.isArray(c)) add(el, c);
      else el.append(c instanceof Node ? c : String(c));
    }
  }
  H.h = h;
  H.append = (el, ...kids) => { add(el, kids); return el; };

  // Simple stroke icons drawn on a 24px grid for this workbench. p=path, c=circle, r=rect; trailing 1 = filled.
  const ICONS = {
    reason: [['p', 'M9 17c0-3-4-4-4-8a7 7 0 0 1 14 0c0 4-4 5-4 8zM10 21h4M12 17v-6l-2-2m2 2 2-2']],
    steer: [['p', 'M4 4v7a3 3 0 0 0 3 3h13m-6-6 6 6-6 6']],
    queue: [['p', 'M3 6h18M3 12h10M3 18h10M18 14v7m-3-3 3 3 3-3']],
    'shield-ask': [['p', 'M12 3 4.5 6v5c0 5 3 8 7.5 10 4.5-2 7.5-5 7.5-10V6zM10 9a2 2 0 1 1 3 1.7q-1 .6-1 1.8M12 15v.2']],
    'shield-edit': [['p', 'M12 3 4.5 6v5c0 5 3 8 7.5 10 4.5-2 7.5-5 7.5-10V6zM9 12l2 2 4-5']],
    'shield-alert': [['p', 'M12 3 4.5 6v5c0 5 3 8 7.5 10 4.5-2 7.5-5 7.5-10V6zM12 8v4m0 3v.2']],
    unlock: [['r', 5, 10, 14, 11, 2], ['p', 'M8 10V7a4 4 0 0 1 8-1M12 14v3']],
    worktree: [['c', 6, 5, 2], ['c', 6, 19, 2], ['c', 18, 7, 2], ['p', 'M6 7v10M6 15.5c0-4 5.5-3 8-4.5 1.6-.9 2.5-1.8 3-2.5']],
    'remote-host': [['r', 3, 4, 18, 13, 2], ['p', 'M8 21h8M12 17v4M7 13h3M16 13h1']],
    plus: [['p', 'M12 5v14M5 12h14']],
    search: [['c', 11, 11, 6.5], ['p', 'M20 20l-4.2-4.2']],
    more: [['c', 5.5, 12, 1.4, 1], ['c', 12, 12, 1.4, 1], ['c', 18.5, 12, 1.4, 1]],
    pin: [['p', 'M9 3.5h6M10 3.5l-.8 6.5L6 13.5h12l-3.2-3.5-.8-6.5M12 13.5V21']],
    archive: [['r', 3.5, 4.5, 17, 4.5, 1], ['p', 'M5.5 9v10h13V9M10 13h4']],
    trash: [['p', 'M4 7h16M9.5 7V4.5h5V7M6.5 7l.9 12.5h9.2l.9-12.5M10 11v5M14 11v5']],
    edit: [['p', 'M4 20h4L19.3 8.7a2.1 2.1 0 0 0-3-3L5 17v3zM14.5 7.5l2.9 2.9']],
    sidebar: [['r', 3, 4.5, 18, 15, 2.5], ['p', 'M9.5 4.5v15']],
    'panel-right': [['r', 3, 4.5, 18, 15, 2.5], ['p', 'M14.5 4.5v15']],
    settings: [['p', 'M4 7h9M17 7h3M4 17h3M11 17h9'], ['c', 15, 7, 2], ['c', 9, 17, 2]],
    'arrow-up': [['p', 'M12 19V5M6 11l6-6 6 6']],
    'arrow-down': [['p', 'M12 5v14M6 13l6 6 6-6']],
    square: [['r', 7, 7, 10, 10, 1.5, 1]],
    'chevron-right': [['p', 'M9.5 6l6 6-6 6']],
    'chevron-down': [['p', 'M6 9.5l6 6 6-6']],
    'chevron-left': [['p', 'M14.5 6l-6 6 6 6']],
    copy: [['r', 8.5, 8.5, 11, 11, 2], ['p', 'M15.5 5.5V5A1.5 1.5 0 0 0 14 3.5H5A1.5 1.5 0 0 0 3.5 5v9A1.5 1.5 0 0 0 5 15.5h.5']],
    check: [['p', 'M5 12.5l4.5 4.5L19 7.5']],
    retry: [['p', 'M4.5 12a7.5 7.5 0 1 0 2.2-5.3M4.5 4.5v4h4']],
    undo: [['p', 'M9 14.5L4 9.5l5-5M4 9.5h10.5a5.5 5.5 0 0 1 0 11H11']],
    file: [['p', 'M6 3h8l4.5 4.5V21H6zM13.5 3v5h5']],
    folder: [['p', 'M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2.5h8.5A1.5 1.5 0 0 1 21 9v9.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z']],
    terminal: [['r', 3, 4.5, 18, 15, 2.5], ['p', 'M7.5 9.5l3 2.5-3 2.5M12.5 15h4']],
    eye: [['p', 'M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z'], ['c', 12, 12, 3]],
    list: [['p', 'M9 6.5h11M9 12h11M9 17.5h11M4.5 6.5h.5M4.5 12h.5M4.5 17.5h.5']],
    bot: [['r', 4.5, 8, 15, 11.5, 3], ['p', 'M12 4.5V8M9 13v1.5M15 13v1.5']],
    globe: [['c', 12, 12, 8.5], ['p', 'M3.5 12h17M12 3.5c3 2.8 3 14.2 0 17M12 3.5c-3 2.8-3 14.2 0 17']],
    grid: [['p', 'M4.5 4.5h6v6h-6zM13.5 4.5h6v6h-6zM4.5 13.5h6v6h-6zM13.5 13.5h6v6h-6z']],
    sparkle: [['p', 'M12 3.5l1.9 5.6 5.6 1.9-5.6 1.9L12 18.5l-1.9-5.6L4.5 11l5.6-1.9z']],
    x: [['p', 'M6.5 6.5l11 11M17.5 6.5l-11 11']],
    alert: [['p', 'M12 4l9 16H3zM12 10v4.5M12 17.2v.3']],
    info: [['c', 12, 12, 8.5], ['p', 'M12 11v5.5M12 7.8v.3']],
    image: [['r', 3.5, 5, 17, 14, 2], ['c', 9, 10, 1.6], ['p', 'M20.5 16l-5-5-8.5 8']],
    paperclip: [['p', 'M20 11.5l-7.8 7.8a5 5 0 0 1-7.1-7.1l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4l7.8-7.8']],
    cpu: [['r', 6.5, 6.5, 11, 11, 2], ['p', 'M9.5 3v3.5M14.5 3v3.5M9.5 17.5V21M14.5 17.5V21M3 9.5h3.5M3 14.5h3.5M17.5 9.5H21M17.5 14.5H21']],
    shield: [['p', 'M12 3.5l7.5 2.8v5.5c0 4.6-3.2 7.8-7.5 8.7-4.3-.9-7.5-4.1-7.5-8.7V6.3z']],
    tool: [['p', 'M14.5 4.5a4.5 4.5 0 0 0 5 5.6l-9.3 9.3a2.3 2.3 0 0 1-3.2-3.2l9.3-9.3a4.5 4.5 0 0 0-1.8-2.4z']],
    diff: [['p', 'M12 4v8M8 8h8M8 18h8']],
    external: [['p', 'M14 4h6v6M20 4l-8.5 8.5M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5']],
    refresh: [['p', 'M19.5 12a7.5 7.5 0 1 1-2.2-5.3M19.5 4.5v4h-4']],
    clock: [['c', 12, 12, 8.5], ['p', 'M12 7.5V12l3 2']],
    circle: [['c', 12, 12, 7.5]],
    'circle-dot': [['c', 12, 12, 7.5], ['c', 12, 12, 3, 1]],
    'check-circle': [['c', 12, 12, 8.5], ['p', 'M8 12.3l2.8 2.7L16 9.5']],
    calendar: [['r', 3.5, 5, 17, 15, 2], ['p', 'M3.5 10h17M8 3v4M16 3v4']],
    message: [['p', 'M4 5.5h16v11H9.5L5 20v-3.5H4z']],
    'switch-model': [['p','M3 7h17l-4-4M21 17H4l4 4M3 7l4 4M21 17l-4-4']],
    play: [['p', 'M8 5.5v13l10.5-6.5z']],
    link: [['p', 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1']],
  };
  function icon(name, cls) {
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('class', 'ic' + (cls ? ' ' + cls : ''));
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    for (const part of ICONS[name] || ICONS.circle) {
      let node;
      if (part[0] === 'p') { node = document.createElementNS(SVG, 'path'); node.setAttribute('d', part[1]); }
      else if (part[0] === 'c') {
        node = document.createElementNS(SVG, 'circle');
        node.setAttribute('cx', part[1]); node.setAttribute('cy', part[2]); node.setAttribute('r', part[3]);
        if (part[4]) node.setAttribute('class', 'fill');
      } else {
        node = document.createElementNS(SVG, 'rect');
        node.setAttribute('x', part[1]); node.setAttribute('y', part[2]);
        node.setAttribute('width', part[3]); node.setAttribute('height', part[4]); node.setAttribute('rx', part[5]);
        if (part[6]) node.setAttribute('class', 'fill');
      }
      svg.append(node);
    }
    return svg;
  }
  H.icon = icon;
  H.fillIcons = root => {
    for (const span of root.querySelectorAll('[data-icon]')) {
      if (span.firstChild) continue;
      span.replaceWith(icon(span.dataset.icon, span.className || ''));
    }
  };

  const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
  H.clamp = clamp;

  H.fmt = {
    base(p) { const s = String(p || '').replace(/[\\/]+$/, ''); return s.split(/[\\/]/).pop() || s; },
    dir(p) { const s = String(p || '').replace(/\\/g, '/'); const i = s.lastIndexOf('/'); return i > 0 ? s.slice(0, i + 1) : ''; },
    num(n) {
      n = Number(n) || 0;
      if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, '') + 'M';
      if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e4 ? 0 : 1).replace(/\.0$/, '') + 'K';
      return String(n);
    },
    dur(ms) {
      if (!(ms >= 0)) return '';
      if (ms < 1000) return (ms / 1000).toFixed(1) + 's';
      const s = Math.round(ms / 1000);
      if (s < 60) return s + 's';
      const m = Math.floor(s / 60);
      if (m < 60) return m + 'm ' + String(s % 60).padStart(2, '0') + 's';
      return Math.floor(m / 60) + 'h ' + String(m % 60).padStart(2, '0') + 'm';
    },
    span(a, b) { const s = Date.parse(a), e = b ? Date.parse(b) : Date.now(); return isFinite(s) && isFinite(e) ? Math.max(0, e - s) : NaN; },
    cost(usd) { if (usd === null || usd === undefined) return ''; return '$' + (usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2)); },
    rel(iso) {
      const t = Date.parse(iso);
      if (!isFinite(t)) return '';
      const d = Date.now() - t;
      if (d < 60e3) return '刚刚';
      if (d < 3600e3) return Math.floor(d / 60e3) + ' 分钟';
      if (d < 86400e3) return Math.floor(d / 3600e3) + ' 小时';
      const days = Math.floor(d / 86400e3);
      if (days === 1) return '昨天';
      if (days < 7) return days + ' 天';
      const dt = new Date(t);
      return (dt.getMonth() + 1) + '/' + dt.getDate();
    },
    time(iso) {
      const t = Date.parse(iso);
      if (!isFinite(t)) return '—';
      return new Date(t).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    },
  };

  /* Escape stack: popovers register a close function; Esc closes the newest one first. */
  const layers = [];
  H.pushLayer = close => {
    const layer = { close };
    layers.push(layer);
    return () => { const i = layers.indexOf(layer); if (i >= 0) layers.splice(i, 1); };
  };
  H.closeTop = () => {
    const layer = layers.pop();
    if (!layer) return false;
    layer.close();
    return true;
  };

  /** Position a fixed element next to an anchor, flipping when it would leave the viewport. */
  H.place = (el, anchor, { side = 'bottom', align = 'start', gap = 4 } = {}) => {
    el.style.position = 'fixed';
    el.style.left = '0px'; el.style.top = '0px';
    const a = anchor.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const vw = innerWidth, vh = innerHeight;
    let top = side === 'top' ? a.top - r.height - gap : a.bottom + gap;
    if (side === 'bottom' && top + r.height > vh - 8) top = a.top - r.height - gap;
    if (side === 'top' && top < 8) top = a.bottom + gap;
    let left = align === 'end' ? a.right - r.width : a.left;
    left = clamp(left, 8, vw - r.width - 8);
    el.style.left = Math.round(left) + 'px';
    el.style.top = Math.round(clamp(top, 8, vh - r.height - 8)) + 'px';
  };

  // Only measure while notices exist. The chat scroll area excludes both toolbars and the queue.
  let toastObserver;
  function trackToastSpace(box) {
    const chat = document.getElementById('chat-scroll');
    if (!chat || toastObserver) return;
    const fit = () => {
      const rect = chat.getBoundingClientRect();
      box.style.setProperty('--chat-inset', Math.max(0, innerWidth - (rect.right || innerWidth)) + 'px');
      box.style.setProperty('--chat-width', (rect.width || innerWidth) + 'px');
      box.style.setProperty('--chat-height', (rect.height || innerHeight / 2) + 'px');
    };
    toastObserver = new ResizeObserver(fit);
    toastObserver.observe(chat);
    toastObserver.observe(document.documentElement);
    fit();
  }

  H.toast = (message, level = 'info', options = {}) => {
    const box = document.getElementById('toasts');
    const item = h('div', { class: 'toast ' + level, role: level === 'error' ? 'alert' : 'status' },
      icon(level === 'error' ? 'alert' : level === 'success' ? 'check' : 'info'),
      h('span', { class: 'toast-text', text: message }));
    const dismiss = () => {
      item.remove();
      if (!box.childElementCount) {
        toastObserver?.disconnect();
        toastObserver = null;
      }
    };
    if (options.action) {
      item.append(h('button', { type: 'button', class: 'toast-action', text: options.action.label, onclick: () => { options.action.run(); dismiss(); } }));
    }
    item.append(h('button', { type: 'button', class: 'toast-close', 'aria-label': '关闭', onclick: dismiss }, icon('x')));
    box.append(item);
    while (box.children.length > 4) box.firstChild.remove();
    trackToastSpace(box);
    setTimeout(dismiss, options.ms || (level === 'error' ? 6000 : 3200));
  };

  H.copy = async text => {
    try { await navigator.clipboard.writeText(text); }
    catch {
      const area = h('textarea', { class: 'sr-only' });
      area.value = text;
      document.body.append(area); area.select();
      try { document.execCommand('copy'); } finally { area.remove(); }
    }
    H.toast('已复制', 'success', { ms: 1400 });
  };

  /** Promise-based confirmation dialog. */
  H.confirm = ({ title, body, ok = '确定', danger = false, cancelLabel = '取消' }) => new Promise(resolve => {
    const okBtn = h('button', { type: 'button', class: 'btn ' + (danger ? 'danger-solid' : 'primary'), text: ok });
    const cancel = cancelLabel && h('button', { type: 'button', class: 'btn', text: cancelLabel });
    const d = h('dialog', { class: 'modal confirm', 'aria-label': title },
      h('h2', { text: title }), body instanceof Node ? body : body ? h('p', { class: 'modal-body', text: body }) : null,
      h('div', { class: 'modal-actions' }, cancel, okBtn));
    let settled = false;
    const done = value => { if (settled) return; settled = true; if (d.open) d.close(); d.remove(); resolve(value); };
    okBtn.addEventListener('click', () => done(true));
    if (cancel) cancel.addEventListener('click', () => done(false));
    d.addEventListener('cancel', e => { e.preventDefault(); done(false); });
    document.body.append(d);
    d.showModal();
    okBtn.focus();
  });

  /** Small dialog that shows a list (used for undo conflicts). */
  H.alertList = (title, intro, items) => {
    const close = h('button', { type: 'button', class: 'btn primary', text: '知道了' });
    const d = h('dialog', { class: 'modal', 'aria-label': title }, h('h2', { text: title }), h('p', { class: 'modal-body', text: intro }),
      h('ul', { class: 'modal-list' }, items.map(i => h('li', { class: 'mono', text: i }))), h('div', { class: 'modal-actions' }, close));
    close.addEventListener('click', () => { d.close(); d.remove(); });
    d.addEventListener('close', () => d.remove());
    document.body.append(d); d.showModal(); close.focus();
  };

  /* Context menu with arrow-key navigation. */
  let activeMenu = null;
  H.menu = (anchor, items, options = {}) => {
    activeMenu?.close();
    const menu = h('div', { class: 'menu', role: 'menu' });
    let removeLayer = () => {};
    const close = () => {
      if (!menu.isConnected) return;
      menu.remove(); removeLayer();
      document.removeEventListener('pointerdown', outside, true);
      if (activeMenu?.menu === menu) activeMenu = null;
      if (options.restoreFocus !== false && anchor.isConnected) anchor.focus({ preventScroll: true });
    };
    const outside = e => { if (!menu.contains(e.target)) close(); };
    for (const it of items) {
      if (it === '-') { menu.append(h('div', { class: 'menu-sep', role: 'separator' })); continue; }
      const b = h('button', { type: 'button', role: 'menuitem', class: 'menu-item' + (it.danger ? ' danger' : '') },
        it.icon ? icon(it.icon) : null, h('span', { text: it.label }), it.hint ? h('kbd', { text: it.hint }) : null);
      b.addEventListener('click', () => { close(); it.onSelect(); });
      menu.append(b);
    }
    menu.addEventListener('keydown', e => {
      const list = [...menu.querySelectorAll('.menu-item')];
      const i = list.indexOf(document.activeElement);
      if (e.key === 'ArrowDown') { e.preventDefault(); list[(i + 1) % list.length].focus(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); list[(i - 1 + list.length) % list.length].focus(); }
      else if (e.key === 'Tab') close();
    });
    document.body.append(menu);
    H.place(menu, anchor, { align: options.align || 'end' });
    removeLayer = H.pushLayer(close);
    setTimeout(() => document.addEventListener('pointerdown', outside, true));
    menu.querySelector('.menu-item')?.focus();
    activeMenu = { menu, close };
    return close;
  };

  /** Object URL for base64 bytes; '' when the data is malformed. Callers revoke it. */
  H.base64Url = (data, mime) => {
    try {
      const bin = atob(data);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return URL.createObjectURL(new Blob([bytes], { type: mime }));
    } catch { return ''; }
  };

  /**
   * Media preview: items are { kind: 'image', src, name, caption } or { kind: 'video', src?, poster?, frames: [{ src, atSec }], name, caption }.
   * ←/→ switch, Esc closes, Delete removes the current item when onRemove is given.
   */
  H.lightbox = (items, start = 0, options = {}) => {
    const list = items.slice();
    let index = Math.max(0, Math.min(start, list.length - 1));
    if (!list.length) return () => {};
    const stage = h('div', { class: 'lightbox-stage' });
    const caption = h('div', { class: 'lightbox-caption' });
    const counter = h('span', { class: 'lightbox-count' });
    const prev = h('button', { type: 'button', class: 'icon-btn lightbox-nav prev', 'aria-label': '上一个', title: '上一个 (←)' }, icon('chevron-left'));
    const next = h('button', { type: 'button', class: 'icon-btn lightbox-nav next', 'aria-label': '下一个', title: '下一个 (→)' }, icon('chevron-right'));
    const closeBtn = h('button', { type: 'button', class: 'icon-btn lightbox-close', 'aria-label': '关闭', title: '关闭 (Esc)' }, icon('x'));
    const annotate=h('button',{type:'button',class:'btn lightbox-annotate',text:'框选标注'});
    annotate.onclick=()=>H.annotations?.image(stage.querySelector('img'),close);
    const removeBtn = options.onRemove ? h('button', { type: 'button', class: 'btn lightbox-remove', text: '移除' }) : null;
    const box = h('div', { class: 'lightbox', role: 'dialog', 'aria-modal': 'true', 'aria-label': '附件预览', tabindex: '-1' },
      h('div', { class: 'lightbox-top' }, counter, h('span', { class: 'grow' }), annotate, removeBtn, closeBtn), prev, stage, next, caption);
    let removeLayer = () => {};
    const close = () => {
      if (!box.isConnected) return;
      box.querySelectorAll('video').forEach(v => v.pause());
      box.remove(); removeLayer();
      if (options.onClose) options.onClose();
    };
    function show() {
      const it = list[index];
      annotate.hidden=it.kind!=='image'||!H.annotations||!H.composer?.annotate;
      stage.replaceChildren();
      if (it.kind === 'image') stage.append(h('img', { class: 'lightbox-img', src: it.src, alt: it.name || '' }));
      else {
        stage.append(it.src ? h('video', { class: 'lightbox-video', src: it.src, poster: it.poster || null, controls: true, preload: 'metadata' })
          : it.poster ? h('img', { class: 'lightbox-img', src: it.poster, alt: it.name || '' }) : h('div', { class: 'lightbox-empty', text: '原视频不可用' }));
        if (it.frames && it.frames.length) {
          stage.append(h('div', { class: 'lightbox-frames', 'aria-label': '将要发送的关键帧' }, it.frames.map(f =>
            h('figure', { class: 'lightbox-frame' }, h('img', { src: f.src, alt: '' }), h('figcaption', { text: Number(f.atSec.toFixed(1)) + 's' })))));
        }
      }
      caption.textContent = [it.name, it.caption].filter(Boolean).join(' · ');
      counter.textContent = list.length > 1 ? `${index + 1} / ${list.length}` : '';
      prev.hidden = next.hidden = list.length < 2;
    }
    const step = d => { if (list.length < 2) return; index = (index + d + list.length) % list.length; show(); };
    const remove = () => {
      if (!options.onRemove) return;
      options.onRemove(index);
      list.splice(index, 1);
      if (!list.length) { close(); return; }
      index = Math.min(index, list.length - 1); show();
    };
    prev.addEventListener('click', () => step(-1));
    next.addEventListener('click', () => step(1));
    closeBtn.addEventListener('click', close);
    if (removeBtn) removeBtn.addEventListener('click', remove);
    box.addEventListener('click', e => { if (e.target === box || e.target === stage) close(); });
    box.addEventListener('keydown', e => {
      if (e.target.tagName === 'VIDEO' && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) return;
      if (e.key === 'ArrowLeft') { e.preventDefault(); step(-1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); step(1); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
      else if (e.key === 'Delete' && options.onRemove) { e.preventDefault(); remove(); }
    });
    document.body.append(box);
    removeLayer = H.pushLayer(close);
    show();
    box.focus();
    return close;
  };

  /** Folder picker: the system dialog in the desktop app, otherwise a modal over /api/folders. Resolves with an absolute path or null. */
  H.pickFolder = async initial => {
    const native = window.harnessDesktop && window.harnessDesktop.pickFolder;
    if (typeof native === 'function') {
      try { return (await native(initial || ((H.state.projects || [])[0] || {}).path || (H.state.recentProjects || [])[0] || '')) || null; }
      catch (e) { H.toast('系统文件夹选择框打开失败，改用内置浏览：' + (e && e.message || e), 'warning'); }
    }
    return browseFolder(initial);
  };
  const browseFolder = initial => new Promise(resolve => {
    const S = H.state;
    const pathInput = h('input', { class: 'input mono', 'aria-label': '当前目录', spellcheck: 'false' });
    const list = h('ul', { class: 'folder-list', 'aria-label': '子文件夹' });
    const error = h('p', { class: 'field-error', hidden: true });
    const up = h('button', { type: 'button', class: 'btn', text: '上一级' });
    const cancel = cancelLabel && h('button', { type: 'button', class: 'btn', text: cancelLabel });
    const use = h('button', { type: 'button', class: 'btn primary', text: '使用此目录' });
    const recent = (S.recentProjects || []).slice(0, 6);
    const recentBox = recent.length ? h('div', { class: 'folder-recent' }, h('div', { class: 'field-label', text: '最近项目' }),
      recent.map(p => h('button', { type: 'button', class: 'recent-item', title: p, onclick: () => done(p) }, icon('folder'), h('span', { class: 'recent-name', text: H.fmt.base(p) }), h('span', { class: 'recent-path', text: p })))) : null;
    const d = h('dialog', { class: 'modal folder-modal', 'aria-label': '选择项目目录' }, h('h2', { text: '选择项目目录' }), recentBox,
      h('div', { class: 'field-label', text: '浏览' }), h('div', { class: 'folder-path' }, pathInput), error, list,
      h('div', { class: 'modal-actions' }, up, h('span', { class: 'grow' }), cancel, use));
    let parent = null, settled = false, seq = 0;
    const done = value => { if (settled) return; settled = true; if (d.open) d.close(); d.remove(); resolve(value); };
    async function load(path) {
      const mine = ++seq;
      error.hidden = true;
      list.replaceChildren(h('li', { class: 'muted', text: '正在读取…' }));
      try {
        const r = await H.api.folders(path);
        if (mine !== seq) return;
        pathInput.value = r.path; parent = r.parent; up.disabled = r.parent === null;
        list.replaceChildren();
        if (!r.folders.length) list.append(h('li', { class: 'muted', text: '没有子文件夹' }));
        for (const f of r.folders) {
          list.append(h('li', {}, h('button', { type: 'button', class: 'folder-item', onclick: () => load(f.path), ondblclick: () => done(f.path) }, icon('folder'), h('span', { text: f.name }))));
        }
      } catch (e) {
        if (mine !== seq) return;
        list.replaceChildren();
        error.textContent = e.message; error.hidden = false;
      }
    }
    pathInput.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); load(pathInput.value.trim()); } });
    up.addEventListener('click', () => { if (parent) load(parent); });
    cancel.addEventListener('click', () => done(null));
    use.addEventListener('click', () => { const v = pathInput.value.trim(); if (v) done(v); });
    d.addEventListener('cancel', e => { e.preventDefault(); done(null); });
    document.body.append(d);
    d.showModal();
    pathInput.value = initial || ((S.projects || [])[0] || {}).path || (S.recentProjects || [])[0] || 'E:/';
    load(pathInput.value);
    use.focus();
  });
})();
