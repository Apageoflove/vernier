// Check both design layers and the Svelte controls that use their tokens.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parse, settingsView } from './next-retrieve-fixture.mjs';
import { readFileSync, readdirSync } from 'node:fs';

const read = (name: string) => readFileSync(new URL(`../../workbench/${name}`, import.meta.url), 'utf8');
const html = read('index.html');
const tokens = read('tokens.css');
const components = read('components.css');

test('the design layers load after app.css and select.css, so they override without editing either', () => {
  const order = ['/app.css', '/select.css', '/tokens.css', '/components.css'].map((href) => html.indexOf(`href="${href}"`));
  assert.ok(order.every((i) => i > 0), JSON.stringify(order));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.match(html, /<link rel="icon"[^>]*href="\/assets\/favicon-32\.png"/);
});

test('tokens.css defines every custom property the stylesheets read and nothing reads an undefined one', () => {
  const defined = new Set<string>();
  for (const css of [read('app.css'), read('select.css'), tokens, components]) for (const m of css.matchAll(/(--[\w-]+)\s*:/g)) defined.add(m[1]);
  const missing = new Set<string>();
  for (const [name, css] of [['tokens.css', tokens], ['components.css', components]] as const) {
    for (const m of css.matchAll(/var\((--[\w-]+)(\s*,)?/g)) if (!m[2] && !defined.has(m[1])) missing.add(`${name}: ${m[1]}`);
  }
  assert.deepEqual([...missing], []);
  // Every legacy variable app.css uses is re-pointed at a token in both themes.
  const legacy = new Set([...read('app.css').matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]));
  const aliases = tokens.slice(tokens.indexOf('Legacy aliases'));
  for (const v of ['--bg', '--fg', '--fg-subtle', '--fg-subtlest', '--border', '--card', '--popover', '--blue', '--primary', '--danger-surface']) {
    assert.ok(legacy.has(v), `app.css still uses ${v}`);
    assert.match(aliases, new RegExp(`${v}:\\s*var\\(--`), `${v} aliased`);
  }
});

const hex = (h: string) => [0, 2, 4].map((i) => parseInt(h.slice(1 + i, 3 + i), 16) / 255);
const lum = (c: string) => { const [r, g, b] = hex(c).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const contrast = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
function theme(name: 'light' | 'dark') {
  const start = name === 'light' ? tokens.indexOf(':root, [data-theme=light] {') : tokens.indexOf('[data-theme=dark] {');
  const block = tokens.slice(start, tokens.indexOf('\n}', start));
  const vars = new Map<string, string>();
  for (const m of block.matchAll(/(--[\w-]+):\s*(#[0-9a-f]{6})\b/gi)) vars.set(m[1], m[2]);
  for (const m of block.matchAll(/(--[\w-]+):\s*var\((--[\w-]+)\)/g)) if (vars.has(m[2])) vars.set(m[1], vars.get(m[2])!);
  return (v: string) => { const c = vars.get(v); assert.ok(c, `${name} ${v}`); return c!; };
}

test('text tokens meet WCAG AA (4.5:1) on every surface they sit on, in both themes', () => {
  for (const name of ['light', 'dark'] as const) {
    const t = theme(name);
    for (const fg of ['--text', '--text-2', '--text-3', '--brand-text', '--success-text', '--warn-text', '--danger-text', '--info-text']) {
      for (const bg of ['--canvas', '--surface-sidebar', '--surface-1', '--surface-overlay']) {
        if (name === 'light' && fg.endsWith('-text') && fg !== '--brand-text') continue; // light semantic text sits on its own soft fill, checked below
        const c = contrast(t(fg), t(bg));
        assert.ok(c >= 4.5, `${name} ${fg} on ${bg}: ${c.toFixed(2)}`);
      }
    }
    for (const [fg, bg] of [['--success-text', '--success-soft'], ['--warn-text', '--warn-soft'], ['--danger-text', '--danger-soft'], ['--info-text', '--info-soft']]) {
      if (name === 'dark') continue; // dark soft fills are translucent; covered by the surface checks above
      assert.ok(contrast(t(fg), t(bg)) >= 4.5, `${name} ${fg} on ${bg}`);
    }
    // The send button and switch use --brand as a fill under --brand-contrast.
    assert.ok(contrast(t('--brand-contrast'), t('--brand')) >= 4.5, `${name} brand button text`);
    // Non-text UI (focus ring, switch track, placeholder-free borders) needs 3:1 against the canvas.
    assert.ok(contrast(t('--brand'), t('--canvas')) >= 3, `${name} focus ring`);
  }
});

test('focus stays visible: an outline ring that box-shadow styling cannot hide, and reduced motion is honoured', () => {
  assert.match(components, /:focus-visible \{ outline: 2px solid/);
  assert.doesNotMatch(components, /(^|\n):focus \{ outline: none; \}/);
  assert.match(components, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(components, /@media \(forced-colors: active\)/);
});

test('settings switch rows are not labels, so only the switch control toggles a setting', async t => {
  assert.match(components, /\.set-row \{ cursor: default; \}/);
  const root = new URL('../../presentation/', import.meta.url);
  const issues: string[] = [];
  let switches = 0;
  // Inspect all branches, including panels hidden behind capability and project checks.
  for (const file of readdirSync(root).filter(name => /^Settings.*\.svelte$/.test(name))) {
    const source = readFileSync(new URL(file, root), 'utf8');
    const ast = parse(source, { modern: true });
    JSON.stringify(ast.fragment, (_, node) => {
      if (node?.type !== 'RegularElement') return node;
      const attribute = (key: string) => {
        const value = node.attributes.find((a: {name:string}) => a.name === key)?.value;
        return Array.isArray(value) ? value[0] : value;
      };
      const classes = attribute('class')?.data?.split(/\s+/) ?? [];
      const location = file + ':' + source.slice(0, node.start).split('\n').length;
      if (node.name === 'label' && classes.includes('set-row')) issues.push(location + ' label.set-row');
      if (node.name === 'input' && classes.includes('switch')) {
        switches++;
        assert.equal(attribute('type')?.data, 'checkbox', location);
        if (attribute('role')?.data !== 'switch') issues.push(location + ' missing role=switch');
        const label = attribute('aria-label');
        if (!label?.expression && !label?.data?.trim()) issues.push(location + ' missing aria-label');
      }
      return node;
    });
  }
  assert.ok(switches > 0);
  const { find, calls, tick } = await settingsView(t, 'SettingsGeneral');
  const input = find<HTMLInputElement>('[data-feature-toggle]');
  assert.ok(input);
  const initial = input.checked;
  const row = input.closest<HTMLElement>('.set-row');
  assert.ok(row);
  row.click();
  await tick();
  assert.equal(input.checked, initial);
  assert.equal(calls.length, 0);
  input.click();
  await tick();
  assert.equal(input.checked, !initial);
  assert.equal(calls.length, 1);
  assert.deepEqual(issues, []);
});

test('brand mark is font-free vector artwork', () => {
  const svg = read('assets/brand-mark.svg');
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.doesNotMatch(svg, /<text|font-family|<image|<script|href=/);
  assert.match(components, /url\(\/assets\/brand-mark\.svg\)/);
  const png = readFileSync(new URL('../../workbench/assets/favicon-32.png', import.meta.url));
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
});
