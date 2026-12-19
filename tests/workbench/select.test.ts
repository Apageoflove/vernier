import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
// workbench/select.js is a browser UMD script; the repo is ESM, so evaluate it with a CommonJS-style module object.
function loadSelect() {
  const module = { exports: {} as any };
  new Function('module', 'exports', 'window', readFileSync(new URL('../../workbench/select.js', import.meta.url), 'utf8'))(module, module.exports, undefined);
  return module.exports;
}
const test = require('node:test');
const assert = require('node:assert/strict');
const { logic, select } = loadSelect();
const { normalizeOptions, filterOptions, highlight, moveIndex, firstEnabled, lastEnabled, createTypeahead, computePlacement, isComposingEvent } = logic;

test('loads without a DOM and exposes only the logic', () => {
  assert.equal(select, null);
  assert.equal(typeof logic.computePlacement, 'function');
});

test('normalizeOptions accepts tuples, strings, objects and groups', () => {
  const items: Array<{ value: string; label: string; group: string; disabled: boolean; description: string }> = normalizeOptions([
    ['ask', '询问'],
    'plain',
    { value: 'full', label: '完全', description: '不再询问', disabled: true },
    { group: 'Magpie', options: [{ value: 'a/b', label: 'B' }, ['a/c', 'C']] },
  ]);
  assert.deepEqual(items.map(i => [i.value, i.label, i.group, i.disabled]), [
    ['ask', '询问', '', false], ['plain', 'plain', '', false], ['full', '完全', '', true], ['a/b', 'B', 'Magpie', false], ['a/c', 'C', 'Magpie', false],
  ]);
  assert.equal(items[2].description, '不再询问');
});

test('normalizeOptions stringifies values so select.value comparisons hold', () => {
  const [a] = normalizeOptions([{ value: 3, label: 'three' }]);
  assert.equal(a.value, '3');
});

const models = normalizeOptions([
  { value: 'auto/deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash', group: 'Magpie', keywords: '深度求索' },
  { value: 'minimax-code/MiniMax-M3.1-Flash', label: 'MiniMax M3.1 Flash', group: 'MiniMax' },
  { value: 'zhipu/glm', label: '智谱 GLM', group: '自定义' },
]);

test('filterOptions matches label, value, keywords and group, all terms required, case-insensitive', () => {
  assert.deepEqual(filterOptions(models, 'flash').map((i: { value: string }) => i.value), ['auto/deepseek-v4.1-flash', 'minimax-code/MiniMax-M3.1-Flash']);
  assert.deepEqual(filterOptions(models, 'MINIMAX flash').map((i: { value: string }) => i.value), ['minimax-code/MiniMax-M3.1-Flash']);
  assert.deepEqual(filterOptions(models, '深度').map((i: { value: string }) => i.value), ['auto/deepseek-v4.1-flash']);
  assert.deepEqual(filterOptions(models, '自定义').map((i: { value: string }) => i.value), ['zhipu/glm']);
  assert.equal(filterOptions(models, '  ').length, 3);
  assert.equal(filterOptions(models, 'nothing').length, 0);
});

test('filterOptions folds full-width input from Chinese IMEs', () => {
  assert.deepEqual(filterOptions(models, 'ＧＬＭ').map((i: { value: string }) => i.value), ['zhipu/glm']);
});

test('highlight returns runs that reassemble the label', () => {
  const runs: Array<{ text: string; match: boolean }> = highlight('DeepSeek V4.1 Flash', 'seek fla');
  assert.equal(runs.map(r => r.text).join(''), 'DeepSeek V4.1 Flash');
  assert.deepEqual(runs.filter(r => r.match).map(r => r.text), ['Seek', 'Fla']);
  assert.deepEqual(highlight('abc', ''), [{ text: 'abc', match: false }]);
});

const list = normalizeOptions([
  { value: 'a', label: 'Apple' }, { value: 'b', label: 'Banana', disabled: true }, { value: 'c', label: 'Cherry' },
  { value: 'd', label: 'Date' }, { value: 'e', label: 'Elder', disabled: true },
]);

test('moveIndex skips disabled options and clamps at the ends', () => {
  assert.equal(moveIndex(list, 0, 1), 2);
  assert.equal(moveIndex(list, 2, -1), 0);
  assert.equal(moveIndex(list, 3, 1), 3, 'last enabled stays put (Elder is disabled)');
  assert.equal(moveIndex(list, 0, -1), 0);
  assert.equal(moveIndex(list, -1, 1), 0, 'no active option: Down goes to first enabled');
  assert.equal(moveIndex(list, -1, -1), 3, 'no active option: Up goes to last enabled');
  assert.equal(moveIndex(list, 0, 10), 3, 'PageDown clamps to last enabled');
  assert.equal(moveIndex([], 0, 1), -1);
});

test('firstEnabled / lastEnabled (Home / End)', () => {
  const l = normalizeOptions([{ value: 'x', label: 'x', disabled: true }, 'y', 'z', { value: 'w', label: 'w', disabled: true }]);
  assert.equal(firstEnabled(l), 1);
  assert.equal(lastEnabled(l), 2);
  assert.equal(firstEnabled(normalizeOptions([{ value: 'q', label: 'q', disabled: true }])), -1);
});

test('typeahead: multi-character search inside the timeout', () => {
  const items = normalizeOptions(['Cat', 'Cherry', 'Chess', 'Dog']);
  const ta = createTypeahead(500);
  assert.equal(ta.next('c', items, -1, 1000), 0);
  assert.equal(ta.next('h', items, 0, 1100), 1);
  assert.equal(ta.next('e', items, 1, 1200), 1);
  assert.equal(ta.next('s', items, 1, 1300), 2);
});

test('typeahead: repeating one character cycles through matches', () => {
  const items = normalizeOptions(['Cat', 'Cherry', 'Dog', 'Chess']);
  const ta = createTypeahead(500);
  assert.equal(ta.next('c', items, -1, 0), 0);
  assert.equal(ta.next('c', items, 0, 100), 1);
  assert.equal(ta.next('c', items, 1, 200), 3);
  assert.equal(ta.next('c', items, 3, 300), 0, 'wraps around');
});

test('typeahead: buffer resets after the timeout and skips disabled options', () => {
  const items = normalizeOptions(['Alpha', { value: 'b', label: 'Beta', disabled: true }, 'Bravo']);
  const ta = createTypeahead(500);
  assert.equal(ta.next('a', items, -1, 0), 0);
  assert.equal(ta.next('b', items, 0, 2000), 2, 'new search after timeout; disabled Beta skipped');
  assert.equal(ta.buffer, 'b');
  assert.equal(ta.next('z', items, 2, 2100), -1);
});

test('typeahead matches CJK labels', () => {
  const items = normalizeOptions(['询问', '自动编辑', '完全']);
  const ta = createTypeahead();
  assert.equal(ta.next('自', items, 0, 0), 1);
});

const vp = { width: 1200, height: 800 };
const anchor = (top: number, left = 100, width = 200, height = 30) => ({ top, bottom: top + height, left, right: left + width, width, height });

test('placement: opens below when the list fits', () => {
  const p = computePlacement({ anchor: anchor(100), popup: { width: 150, height: 300 }, viewport: vp });
  assert.deepEqual(p, { side: 'bottom', top: 134, left: 100, width: 200, maxHeight: 300 });
});

test('placement: flips above near the bottom edge', () => {
  const p = computePlacement({ anchor: anchor(700), popup: { width: 200, height: 300 }, viewport: vp });
  assert.equal(p.side, 'top');
  assert.equal(p.top, 700 - 4 - 300);
  assert.equal(p.maxHeight, 300);
});

test('placement: shrinks to the larger side when neither fits', () => {
  const p = computePlacement({ anchor: anchor(300), popup: { width: 200, height: 900 }, viewport: vp });
  assert.equal(p.side, 'bottom', 'below (800-330-12=458) beats above (288)');
  assert.equal(p.maxHeight, 458);
  assert.ok(p.top + p.maxHeight <= vp.height - 8);
  const q = computePlacement({ anchor: anchor(600), popup: { width: 200, height: 900 }, viewport: vp });
  assert.equal(q.side, 'top');
  assert.equal(q.maxHeight, 600 - 4 - 8);
  assert.equal(q.top, 8);
});

test('placement: clamps horizontally inside the viewport and caps width', () => {
  const right = computePlacement({ anchor: anchor(100, 1100, 80), popup: { width: 300, height: 100 }, viewport: vp });
  assert.equal(right.left, 1200 - 8 - 300);
  const wide = computePlacement({ anchor: anchor(100, 0, 80), popup: { width: 5000, height: 100 }, viewport: vp });
  assert.equal(wide.width, 1200 - 16);
  assert.equal(wide.left, 8);
});

test('placement: RTL aligns to the anchor right edge', () => {
  const p = computePlacement({ anchor: anchor(100, 500, 200), popup: { width: 260, height: 100 }, viewport: vp, dir: 'rtl' });
  assert.equal(p.left, 700 - 260);
  assert.equal(p.width, 260);
});

test('placement: popup is at least as wide as the trigger', () => {
  const p = computePlacement({ anchor: anchor(100, 100, 320), popup: { width: 180, height: 100 }, viewport: vp });
  assert.equal(p.width, 320);
});

test('IME composition keydowns are recognised (Enter while picking pinyin must not select)', () => {
  assert.equal(isComposingEvent({ key: 'Enter', isComposing: true }), true);
  assert.equal(isComposingEvent({ key: 'Process', keyCode: 229 }), true);
  assert.equal(isComposingEvent({ key: 'Enter', keyCode: 13, isComposing: false }), false);
});
