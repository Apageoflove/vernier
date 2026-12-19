/*
 * H.select: dependency-free custom dropdown for the 执衡 workbench.
 *
 * Pattern: WAI-ARIA 1.2 select-only combobox (https://www.w3.org/WAI/ARIA/apg/patterns/combobox/). The trigger
 * is a <button role=combobox>; the popup is a role=listbox portaled to <body> so overflow:hidden parents and
 * the composer container cannot clip it. With search enabled the popup gets a text input that becomes the
 * focused combobox while open (aria-activedescendant points at the active option in both cases).
 *
 *   H.select(host, { options, value, onChange, searchable, placeholder, disabled, label, variant })
 *   H.upgradeNativeSelect(selectEl, extra)  // in place; keeps select.value and 'change' events working
 *   H.upgradeAllSelects(root)
 *
 * Options: [{ value, label, description, icon, meta, disabled, group, keywords }], [[value, label]], strings,
 * or [{ group: '名称', options: [...] }].
 *
 * The pure logic (normalize, filter, navigation, typeahead, placement) is exported for node --test.
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root && root.document) {
    root.H = root.H || {};
    root.H.select = api.select;
    root.H.upgradeNativeSelect = api.upgradeNativeSelect;
    root.H.upgradeAllSelects = api.upgradeAllSelects;
    root.H.selectLogic = api.logic;
  }
})(typeof window !== 'undefined' ? window : null, function (win) {
  'use strict';

  /* =========================== pure logic =========================== */

  function normalizeOptions(input) {
    const out = [];
    const push = (o, group) => {
      if (o == null) return;
      if (typeof o === 'string' || typeof o === 'number') o = { value: String(o), label: String(o) };
      else if (Array.isArray(o)) o = { value: String(o[0]), label: String(o[1] ?? o[0]) };
      else if (Array.isArray(o.options)) { for (const c of o.options) push(c, o.group ?? o.label ?? ''); return; }
      out.push({
        value: String(o.value ?? ''),
        label: String(o.label ?? o.value ?? ''),
        description: o.description ? String(o.description) : '',
        meta: o.meta ? String(o.meta) : '',
        icon: o.icon || null,
        disabled: !!o.disabled,
        group: String(o.group ?? group ?? ''),
        keywords: o.keywords ? String(o.keywords) : '',
      });
    };
    for (const o of input || []) push(o, '');
    return out;
  }

  const fold = s => String(s).normalize('NFKC').toLocaleLowerCase();

  /** Items whose label, value, description or keywords contain every whitespace-separated term. */
  function filterOptions(items, query) {
    const terms = fold(query || '').trim().split(/\s+/).filter(Boolean);
    if (!terms.length) return items.slice();
    return items.filter(it => {
      const hay = fold(it.label + '\u0000' + it.value + '\u0000' + it.description + '\u0000' + it.keywords + '\u0000' + it.group);
      return terms.every(t => hay.includes(t));
    });
  }

  /** Split a label into [{ text, match }] runs for the first case-insensitive occurrence of each term. */
  function highlight(label, query) {
    const text = String(label);
    const terms = fold(query || '').trim().split(/\s+/).filter(Boolean);
    if (!terms.length) return [{ text, match: false }];
    const lower = fold(text);
    // NFKC can change length (e.g. full-width letters stay 1:1, ligatures do not); fall back to no highlight.
    if (lower.length !== text.length) return [{ text, match: false }];
    const marks = new Array(text.length).fill(false);
    for (const t of terms) {
      const i = lower.indexOf(t);
      if (i >= 0) for (let k = i; k < i + t.length; k++) marks[k] = true;
    }
    const runs = [];
    for (let i = 0; i < text.length; i++) {
      const last = runs[runs.length - 1];
      if (last && last.match === marks[i]) last.text += text[i];
      else runs.push({ text: text[i], match: marks[i] });
    }
    return runs;
  }

  function firstEnabled(items) { return items.findIndex(it => !it.disabled); }
  function lastEnabled(items) {
    for (let i = items.length - 1; i >= 0; i--) if (!items[i].disabled) return i;
    return -1;
  }

  /** Move from `current` by `delta`, skipping disabled items and clamping at the ends (no wrap, per APG). */
  function moveIndex(items, current, delta) {
    if (!items.length) return -1;
    if (current < 0) return delta > 0 ? firstEnabled(items) : lastEnabled(items);
    const step = delta > 0 ? 1 : -1;
    let target = current, moved = 0, i = current;
    while (moved < Math.abs(delta)) {
      i += step;
      if (i < 0 || i >= items.length) break;
      if (!items[i].disabled) { target = i; moved++; }
    }
    return target;
  }

  /**
   * Typeahead per APG: characters typed within `timeout` ms form a search string. A repeated single
   * character cycles through items starting with it; otherwise the search starts at the current item.
   */
  function createTypeahead(timeout = 500) {
    let buffer = '', last = 0;
    const api = {
      reset() { buffer = ''; last = 0; },
      get buffer() { return buffer; },
      next(char, items, current, now = Date.now()) {
        if (now - last > timeout) buffer = '';
        last = now;
        buffer += fold(char);
        const n = items.length;
        if (!n) return -1;
        const allSame = buffer.length > 1 && [...buffer].every(c => c === buffer[0]);
        const needle = allSame ? buffer[0] : buffer;
        const start = buffer.length === 1 || allSame ? current + 1 : Math.max(current, 0);
        for (let k = 0; k < n; k++) {
          const i = (((start + k) % n) + n) % n;
          const it = items[i];
          if (!it.disabled && fold(it.label).startsWith(needle)) return i;
        }
        return -1;
      },
    };
    return api;
  }

  /**
   * Where to put the popup. Prefers below; flips above when the list does not fit below and there is more
   * room above. Keeps the popup inside the viewport with `margin`. In RTL the popup aligns to the anchor's
   * right edge.
   */
  function computePlacement({ anchor, popup, viewport, gap = 4, margin = 8, dir = 'ltr', matchWidth = true }) {
    const below = viewport.height - anchor.bottom - gap - margin;
    const above = anchor.top - gap - margin;
    const want = popup.height;
    // Stay below when the list fits there, or when below is at least as roomy as above.
    const side = want <= below || below >= above ? 'bottom' : 'top';
    const space = Math.max(0, side === 'bottom' ? below : above);
    const maxHeight = Math.min(want, space);
    const height = maxHeight;
    const maxWidth = Math.max(0, viewport.width - margin * 2);
    const width = Math.min(Math.max(matchWidth ? anchor.width : 0, popup.width), maxWidth);
    let left = dir === 'rtl' ? anchor.right - width : anchor.left;
    left = Math.min(Math.max(left, margin), viewport.width - margin - width);
    let top = side === 'bottom' ? anchor.bottom + gap : anchor.top - gap - height;
    top = Math.min(Math.max(top, margin), Math.max(margin, viewport.height - margin - height));
    return { side, top: Math.round(top), left: Math.round(left), width: Math.round(width), maxHeight: Math.round(maxHeight) };
  }

  /** Whether a keydown is part of an IME composition (Chinese pinyin, Japanese kana...). */
  function isComposingEvent(e) { return !!(e.isComposing || e.keyCode === 229); }

  const logic = { normalizeOptions, filterOptions, highlight, moveIndex, firstEnabled, lastEnabled, createTypeahead, computePlacement, isComposingEvent };

  if (!win || !win.document) return { logic, select: null, upgradeNativeSelect: null, upgradeAllSelects: null };

  /* =========================== DOM =========================== */

  const doc = win.document;
  const SVG = 'http://www.w3.org/2000/svg';
  const PATHS = {
    'chevron-down': 'M6 9.5l6 6 6-6',
    check: 'M5 12.5l4.5 4.5L19 7.5',
    search: 'M20 20l-4.2-4.2M17.5 11a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0z',
  };
  function icon(name, cls) {
    if (win.H && typeof win.H.icon === 'function' && name !== 'search') {
      const el = win.H.icon(name, cls);
      if (el) return el;
    }
    const svg = doc.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('class', 'ic' + (cls ? ' ' + cls : ''));
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    const p = doc.createElementNS(SVG, 'path');
    p.setAttribute('d', PATHS[name] || PATHS.check);
    svg.append(p);
    return svg;
  }
  function el(tag, cls, attrs) {
    const n = doc.createElement(tag);
    if (cls) n.className = cls;
    if (attrs) for (const k in attrs) if (attrs[k] != null && attrs[k] !== false) n.setAttribute(k, attrs[k] === true ? '' : attrs[k]);
    return n;
  }
  function iconNode(spec) {
    if (!spec) return null;
    if (typeof spec === 'string') return icon(spec);
    if (spec.nodeType) return spec.cloneNode(true);
    return null;
  }

  let uid = 0;
  let openInstance = null;

  function select(host, opts = {}) {
    if (!host) throw new Error('H.select: host element is required');
    const id = 'hs' + (++uid);
    let items = normalizeOptions(opts.options);
    let value = opts.value != null ? String(opts.value) : null;
    let disabled = !!opts.disabled;
    let searchable = opts.searchable;
    const placeholder = opts.placeholder || '请选择';
    const typeahead = createTypeahead();

    host.classList.add('h-select');
    if (opts.variant) for (const v of String(opts.variant).split(/\s+/)) if (v) host.classList.add(v);

    const btn = el('button', 'h-select-btn', {
      type: 'button', role: 'combobox', id: id + '-btn', 'aria-haspopup': 'listbox', 'aria-expanded': 'false', 'aria-controls': id + '-list',
    });
    if (opts.label) btn.setAttribute('aria-label', opts.label);
    if (opts.labelledBy) btn.setAttribute('aria-labelledby', opts.labelledBy);
    if (opts.title) btn.title = opts.title;
    const lead = el('span', 'hs-icon');
    if (opts.icon) lead.append(iconNode(opts.icon));
    else lead.hidden = true;
    const labelEl = el('span', 'hs-label');
    btn.append(lead, labelEl, icon('chevron-down', 'hs-chev'));
    host.append(btn);

    // popup (created on open)
    let pop = null, list = null, search = null, view = [], active = -1, composing = false, cleanup = [];

    const current = () => items.find(it => it.value === value) || null;
    function render() {
      const cur = current();
      labelEl.textContent = cur ? cur.label : placeholder;
      labelEl.classList.toggle('placeholder', !cur);
      if (!opts.icon) {
        lead.replaceChildren();
        const n = cur && iconNode(cur.icon);
        if (n) lead.append(n);
        lead.hidden = !n;
      }
      btn.disabled = disabled;
      btn.setAttribute('aria-disabled', disabled ? 'true' : 'false');
    }

    function isSearchable() { return searchable === undefined ? items.length > 8 : !!searchable; }

    function buildList(query) {
      view = filterOptions(items, query);
      list.replaceChildren();
      if (!view.length) {
        list.append(Object.assign(el('div', 'hs-empty', { role: 'presentation' }), { textContent: opts.emptyText || '没有匹配项' }));
        setActive(-1);
        return;
      }
      let groupBox = list, lastGroup = null, gi = 0;
      view.forEach((it, i) => {
        if (it.group && it.group !== lastGroup) {
          lastGroup = it.group;
          const gid = `${id}-g${gi++}`;
          groupBox = el('div', null, { role: 'group', 'aria-labelledby': gid });
          const head = el('div', 'hs-group', { id: gid, role: 'presentation' });
          head.textContent = it.group;
          groupBox.append(head);
          list.append(groupBox);
        } else if (!it.group && lastGroup !== null) { groupBox = list; lastGroup = null; }
        const o = el('div', 'hs-option', {
          role: 'option', id: `${id}-o${i}`, 'aria-selected': it.value === value ? 'true' : 'false', 'aria-disabled': it.disabled ? 'true' : null,
        });
        o.dataset.index = String(i);
        const ic = iconNode(it.icon);
        if (ic) { const s = el('span', 'hs-oicon'); s.append(ic); o.append(s); }
        const txt = el('span', 'hs-otext');
        const lab = el('span', 'hs-olabel');
        for (const run of highlight(it.label, query)) {
          if (run.match) { const m = doc.createElement('mark'); m.textContent = run.text; lab.append(m); }
          else lab.append(run.text);
        }
        txt.append(lab);
        if (it.description) { const d = el('span', 'hs-odesc'); d.textContent = it.description; txt.append(d); }
        o.append(txt);
        if (it.meta) { const m = el('span', 'hs-ometa'); m.textContent = it.meta; o.append(m); }
        o.append(icon('check', 'hs-check'));
        groupBox.append(o);
      });
      const sel = view.findIndex(it => it.value === value && !it.disabled);
      setActive(query ? firstEnabled(view) : sel >= 0 ? sel : firstEnabled(view));
    }

    function setActive(i) {
      const prev = list && list.querySelector('[data-active]');
      if (prev) prev.removeAttribute('data-active');
      active = i;
      const focusEl = search || btn;
      if (i < 0 || !list) { focusEl.removeAttribute('aria-activedescendant'); return; }
      const o = list.querySelector(`[data-index="${i}"]`);
      if (!o) return;
      o.setAttribute('data-active', '');
      focusEl.setAttribute('aria-activedescendant', o.id);
      const row = o.getBoundingClientRect();
      const bounds = list.getBoundingClientRect();
      if (row.top < bounds.top) list.scrollTop -= bounds.top - row.top;
      else if (row.bottom > bounds.bottom) list.scrollTop += row.bottom - bounds.bottom;
    }

    let anchorRect;
    function place() {
      if (!pop) return;
      const a = anchorRect = btn.getBoundingClientRect();
      pop.style.maxHeight = '';
      pop.style.width = '';
      const natural = pop.getBoundingClientRect();
      const dir = win.getComputedStyle(host).direction === 'rtl' ? 'rtl' : 'ltr';
      const p = computePlacement({
        anchor: a, popup: { width: Math.max(natural.width, opts.minWidth || 0), height: Math.min(natural.height, opts.maxHeight || 360) },
        viewport: { width: win.innerWidth, height: win.innerHeight }, dir,
      });
      pop.dataset.side = p.side;
      pop.style.left = p.left + 'px';
      pop.style.top = p.top + 'px';
      pop.style.width = p.width + 'px';
      pop.style.maxHeight = p.maxHeight + 'px';
    }

    function open(initial) {
      if (disabled || pop) return;
      if (openInstance && openInstance !== api) openInstance.close(false);
      openInstance = api;
      pop = el('div', 'h-select-list', { id: id + '-pop' });
      const themed = host.closest('[data-theme]');
      if (themed) pop.dataset.theme = themed.getAttribute('data-theme');
      pop.dir = win.getComputedStyle(host).direction;
      list = el('div', 'hs-options', { role: 'listbox', id: id + '-list', tabindex: '-1' });
      const name = btn.getAttribute('aria-label');
      if (name) list.setAttribute('aria-label', name);
      else list.setAttribute('aria-labelledby', btn.getAttribute('aria-labelledby') || btn.id);
      if (isSearchable()) {
        const row = el('div', 'hs-search');
        search = el('input', null, {
          type: 'text', role: 'combobox', 'aria-expanded': 'true', 'aria-controls': list.id, 'aria-autocomplete': 'list',
          'aria-label': opts.searchLabel || '搜索选项', placeholder: opts.searchPlaceholder || '搜索…', autocomplete: 'off', spellcheck: 'false',
        });
        row.append(icon('search'), search);
        pop.append(row);
      }
      pop.append(list);
      // An open dialog or popover sits in the top layer above a popup portaled to <body>.
      const popover = host.closest(':popover-open');
      (popover || host.closest('dialog[open]') || doc.body).append(pop);
      btn.setAttribute('aria-expanded', 'true');
      buildList('');
      place();
      setActive(active);
      if (initial === 'first') setActive(firstEnabled(view));
      else if (initial === 'last') setActive(lastEnabled(view));
      else if (typeof initial === 'number') setActive(initial);
      if (search) search.focus({ preventScroll: true });

      // keep focus where it is while clicking inside the popup
      pop.addEventListener('mousedown', e => { if (e.target !== search) e.preventDefault(); });
      list.addEventListener('pointermove', e => {
        const o = e.target.closest('.hs-option');
        if (o && o.getAttribute('aria-disabled') !== 'true') { const i = Number(o.dataset.index); if (i !== active) setActive(i); }
      });
      list.addEventListener('click', e => {
        const o = e.target.closest('.hs-option');
        if (!o || o.getAttribute('aria-disabled') === 'true') return;
        commit(view[Number(o.dataset.index)]);
        close(true);
      });
      if (search) {
        search.addEventListener('compositionstart', () => { composing = true; });
        search.addEventListener('compositionend', () => { composing = false; buildList(search.value); });
        search.addEventListener('input', e => { if (composing || e.isComposing) return; buildList(search.value); });
        search.addEventListener('keydown', onKey);
      }
      const outside = e => { if (!pop || pop.contains(e.target) || btn.contains(e.target)) return; close(false); };
      // Scrolling an ancestor moves the anchor. A sibling input can scroll on blur without moving it.
      const onScroll = e => {
        if (e.target !== win && !e.target.contains?.(btn)) return;
        const current = btn.getBoundingClientRect();
        if (current.top !== anchorRect.top || current.left !== anchorRect.left) close(false);
      };
      const onResize = () => close(false);
      const onBlur = () => close(false);
      doc.addEventListener('pointerdown', outside, true);
      win.addEventListener('scroll', onScroll, true);
      win.addEventListener('resize', onResize);
      win.addEventListener('blur', onBlur);
      cleanup = [
        () => doc.removeEventListener('pointerdown', outside, true),
        () => win.removeEventListener('scroll', onScroll, true),
        () => win.removeEventListener('resize', onResize),
        () => win.removeEventListener('blur', onBlur),
      ];
      if (popover) {
        const onToggle = e => { if (e.newState === 'closed') close(false); };
        popover.addEventListener('beforetoggle', onToggle);
        cleanup.push(() => popover.removeEventListener('beforetoggle', onToggle));
      }
      if (win.H && typeof win.H.pushLayer === 'function') {
        const remove = win.H.pushLayer(() => close(true));
        cleanup.push(remove);
      }
    }

    function close(restoreFocus) {
      if (!pop) return;
      for (const f of cleanup) { try { f(); } catch { /* listener already gone */ } }
      cleanup = [];
      pop.remove();
      pop = list = search = null;
      view = []; active = -1; composing = false;
      typeahead.reset();
      btn.setAttribute('aria-expanded', 'false');
      btn.removeAttribute('aria-activedescendant');
      if (openInstance === api) openInstance = null;
      if (restoreFocus) btn.focus({ preventScroll: true });
    }

    function commit(it) {
      if (!it || it.disabled) return;
      const changed = it.value !== value;
      value = it.value;
      render();
      if (changed && typeof opts.onChange === 'function') opts.onChange(value, it);
    }

    function onKey(e) {
      if (isComposingEvent(e) || composing) return;
      const isOpen = !!pop;
      const k = e.key;
      if (!isOpen) {
        if (k === 'ArrowDown' || k === 'ArrowUp' || k === 'Enter' || k === ' ') { e.preventDefault(); open(k === 'ArrowUp' && !e.altKey ? 'cur' : undefined); return; }
        if (k === 'Home') { e.preventDefault(); open('first'); return; }
        if (k === 'End') { e.preventDefault(); open('last'); return; }
        if (k.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey && k !== ' ') {
          e.preventDefault();
          if (isSearchable()) {
            open();
            search.value = k;
            buildList(k);
            return;
          }
          const base = items.findIndex(it => it.value === value);
          const i = typeahead.next(k, items, base);
          open(); if (i >= 0) setActive(i);
        }
        return;
      }
      switch (k) {
        case 'ArrowDown': e.preventDefault(); setActive(moveIndex(view, active, 1)); break;
        case 'ArrowUp':
          e.preventDefault();
          if (e.altKey) { commit(view[active]); close(true); } else setActive(moveIndex(view, active, -1));
          break;
        case 'PageDown': e.preventDefault(); setActive(moveIndex(view, active, 10)); break;
        case 'PageUp': e.preventDefault(); setActive(moveIndex(view, active, -10)); break;
        case 'Home': if (!search) { e.preventDefault(); setActive(firstEnabled(view)); } break;
        case 'End': if (!search) { e.preventDefault(); setActive(lastEnabled(view)); } break;
        case 'Enter': e.preventDefault(); if (active >= 0) commit(view[active]); close(true); break;
        case ' ':
          if (search) break; // a space belongs to the search text
          e.preventDefault(); if (active >= 0) commit(view[active]); close(true); break;
        case 'Escape': e.preventDefault(); e.stopPropagation(); close(true); break;
        case 'Tab': {
          // Focus the trigger before the default Tab action runs so focus continues from the trigger, not from
          // the end of <body> where the portaled search input lives.
          const fromSearch = !!search;
          if (active >= 0) commit(view[active]);
          close(false);
          if (fromSearch) btn.focus({ preventScroll: true });
          break;
        }
        default:
          if (!search && k.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
            const i = typeahead.next(k, view, active);
            if (i >= 0) setActive(i);
          }
      }
    }

    // Keyboard activation is handled in keydown. Browsers also synthesize a click for Enter (keypress) and
    // Space (keyup) on a <button>, which would undo what keydown just did. Screen readers also send detail-0
    // clicks, so filter by "a key was just handled" rather than by event.detail.
    let keyHandled = false;
    btn.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') keyHandled = true; }, true);
    btn.addEventListener('keyup', e => { if (e.key === ' ') e.preventDefault(); setTimeout(() => { keyHandled = false; }); });
    btn.addEventListener('click', () => { if (keyHandled) { keyHandled = false; return; } if (pop) close(true); else open(); });
    btn.addEventListener('keydown', onKey);

    const api = {
      el: host, button: btn,
      get value() { return value; },
      set value(v) { value = v == null ? null : String(v); render(); if (pop) buildList(search ? search.value : ''); },
      get options() { return items.slice(); },
      setOptions(next, nextValue) {
        items = normalizeOptions(next);
        if (nextValue !== undefined) value = nextValue == null ? null : String(nextValue);
        render(); if (pop) { buildList(search ? search.value : ''); place(); }
      },
      setDisabled(d) { disabled = !!d; if (disabled) close(false); render(); },
      setSearchable(s) { searchable = s; },
      open: () => open(), close: () => close(true), isOpen: () => !!pop,
      focus: () => btn.focus(),
      destroy() { close(false); btn.remove(); host.classList.remove('h-select'); },
    };
    render();
    return api;
  }

  /* --------------------- native <select> upgrade --------------------- */

  const SELECT_PROTO = win.HTMLSelectElement && win.HTMLSelectElement.prototype;
  const valueDesc = SELECT_PROTO && Object.getOwnPropertyDescriptor(SELECT_PROTO, 'value');
  const indexDesc = SELECT_PROTO && Object.getOwnPropertyDescriptor(SELECT_PROTO, 'selectedIndex');

  function readNative(s) {
    const out = [];
    for (const child of s.children) {
      if (child.tagName === 'OPTGROUP') {
        for (const o of child.children) if (o.tagName === 'OPTION') out.push(fromOption(o, child.label, child.disabled));
      } else if (child.tagName === 'OPTION') out.push(fromOption(child, '', false));
    }
    return out;
  }
  function fromOption(o, group, groupDisabled) {
    return {
      value: o.value, label: o.label || o.textContent, group,
      disabled: o.disabled || groupDisabled, hidden: o.hidden || o.parentElement?.hidden,
      description: o.dataset.desc || '', icon: o.dataset.icon || null, meta: o.dataset.meta || '', keywords: o.dataset.keywords || '',
    };
  }

  function upgradeNativeSelect(s, extra = {}) {
    if (!s || s.tagName !== 'SELECT') throw new Error('upgradeNativeSelect: expected a <select>');
    if (s._hSelect) return s._hSelect;
    if (s.multiple || s.size > 1) return null; // listbox-style selects keep native rendering

    const host = doc.createElement('span');
    const inChip = !!s.closest('.select-chip');
    const variant = extra.variant || (inChip ? 'chip-style' : s.classList.contains('input') ? 'block' : '');
    s.parentNode.insertBefore(host, s);
    host.append(s);

    // A wrapping <label class="chip select-chip"> would also contain the option text, so aria-label wins.
    const labels = !s.getAttribute('aria-label') && s.labels ? [...s.labels].filter(l => !l.contains(s)) : [];
    const labelledBy = labels.map(l => l.id || (l.id = 'hsl' + (++uid))).join(' ');
    const visibleOptions = () => readNative(s).filter(o => !o.hidden);
    const ctl = select(host, {
      options: visibleOptions(), value: s.value, variant,
      label: s.getAttribute('aria-label') || (labelledBy ? null : s.title || null),
      labelledBy: labelledBy || null,
      title: s.title || (inChip && s.closest('.select-chip').title) || null,
      searchable: extra.searchable,
      placeholder: extra.placeholder,
      disabled: s.disabled,
      onChange: v => {
        valueDesc.set.call(s, v);
        s.dispatchEvent(new win.Event('input', { bubbles: true }));
        s.dispatchEvent(new win.Event('change', { bubbles: true }));
      },
    });
    s.classList.add('h-select-native');
    s.tabIndex = -1;
    s.setAttribute('aria-hidden', 'true');

    const syncValue = () => { if (ctl.value !== s.value) ctl.value = s.value; };
    const syncAll = () => { ctl.setOptions(visibleOptions(), s.value); ctl.setDisabled(s.disabled); };

    // Existing code assigns select.value / selectedIndex without events; mirror those writes.
    Object.defineProperty(s, 'value', {
      configurable: true,
      get() { return valueDesc.get.call(this); },
      set(v) { valueDesc.set.call(this, v); syncValue(); },
    });
    Object.defineProperty(s, 'selectedIndex', {
      configurable: true,
      get() { return indexDesc.get.call(this); },
      set(v) { indexDesc.set.call(this, v); syncValue(); },
    });
    s.addEventListener('change', syncValue);  // e.g. Playwright selectOption on the hidden native element
    s.addEventListener('focus', () => ctl.focus()); // <label for> clicks land on the native element
    const mo = new win.MutationObserver(syncAll);
    mo.observe(s, { childList: true, subtree: true, attributes: true, characterData: true, attributeFilter: ['disabled', 'label', 'value', 'hidden', 'selected', 'data-desc', 'data-icon', 'data-meta', 'data-keywords'] });

    const destroy = ctl.destroy;
    ctl.native = s;
    ctl.destroy = () => {
      mo.disconnect();
      delete s.value; delete s.selectedIndex;
      s.classList.remove('h-select-native'); s.removeAttribute('aria-hidden'); s.removeAttribute('tabindex');
      destroy();
      host.replaceWith(s);
      delete s._hSelect;
    };
    s._hSelect = ctl;
    return ctl;
  }

  function upgradeAllSelects(rootEl = doc, extra) {
    const out = [];
    for (const s of rootEl.querySelectorAll('select:not(.h-select-native):not([data-native])')) {
      const c = upgradeNativeSelect(s, extra);
      if (c) out.push(c);
    }
    return out;
  }

  return { logic, select, upgradeNativeSelect, upgradeAllSelects };
});
