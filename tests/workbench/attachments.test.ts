// Exercise the same typed attachment policy exported by installComposer and consumed by Svelte.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { Page } from 'playwright';
import type { Chip, Frame, Payload } from '../../presentation/composer-document.ts';
import * as A from '../../presentation/composer-media.ts';
const L = A.LIMITS;

// These methods are installed on the browser global by the production composer.
declare const H: { attach: Pick<typeof A, 'pasteFiles' | 'imeBlocks'> };

/** Native clipboard lists and keyboard events require a browser realm. */
async function mediaPage(t: TestContext): Promise<Page> {
  const { composerPage } = await import(new URL('./next-composer-fixture.mjs', import.meta.url).href);
  return composerPage(t);
}

const vision = { known: true, vision: true, video: false, label: 'vl', id: 'vl' };
const blind = { known: true, vision: false, video: false, label: 'deepseek', id: 'auto/deepseek' };
const unknown = A.modelCaps([], null);

test('classify covers every kind, capability and path combination', () => {
  const table: Array<[Payload['kind'], boolean, A.Caps, ReturnType<typeof A.classify>]> = [
    ['image', true, vision, 'image'], ['image', false, vision, 'image'],
    ['image', true, blind, 'prompt-path'], ['image', false, blind, 'prompt-model'],
    ['image', true, unknown, 'image'], ['image', false, unknown, 'image'],
    ['video', true, vision, 'video'], ['video', false, vision, 'reject'],
    ['video', true, blind, 'prompt-path'], ['video', false, blind, 'reject'],
    ['video', true, unknown, 'video'], ['video', false, unknown, 'reject'],
    ['file', true, vision, 'path'], ['file', false, vision, 'reject'],
    ['file', true, blind, 'path'], ['file', false, blind, 'reject'],
    ['file', true, unknown, 'path'], ['file', false, unknown, 'reject'],
  ];
  assert.equal(table.length, 18);
  for (const [kind, hasPath, caps, expected] of table) assert.equal(A.classify(kind, hasPath, caps), expected, `${kind} path=${hasPath} caps=${JSON.stringify(caps)}`);
});

test('modelCaps treats a missing or unlisted model as unknown and reads vision/video flags', () => {
  assert.equal(unknown.known, false);
  assert.equal(unknown.vision, true, 'unknown models do not block; the backend decides');
  assert.equal(A.modelCaps([{ id: 'x' }], 'y').known, false);
  const c = A.modelCaps([{ id: 'a', label: 'A', vision: false, video: true }], 'a');
  assert.deepEqual({ ...c }, { known: true, vision: false, video: true, label: 'A', id: 'a' });
});

test('kindOf and mimeOf fall back to the extension when the type is empty', () => {
  assert.equal(A.kindOf(new File([], 'a', { type: 'image/png' })), 'image');
  assert.equal(A.kindOf(new File([], 'a', { type: 'video/mp4' })), 'video');
  assert.equal(A.kindOf(new File([], 'clip.MKV', { type: '' })), 'video');
  assert.equal(A.kindOf(new File([], 'photo.jpeg', { type: '' })), 'image');
  assert.equal(A.kindOf(new File([], 'a.pdf', { type: 'application/pdf' })), 'file');
  assert.equal(A.mimeOf(new File([], 'x.mov', { type: '' })), 'video/quicktime');
  assert.equal(A.mimeOf(new File([], 'x.unknown', { type: '' })), '');
});

test('fitWithin scales the longest edge to the limit', () => {
  assert.deepEqual({ ...A.fitWithin(4032, 3024, 2000) }, { width: 2000, height: 1500 });
  assert.deepEqual({ ...A.fitWithin(1000, 3000, 2000) }, { width: 667, height: 2000 });
  assert.deepEqual({ ...A.fitWithin(1920, 1080, 2000) }, { width: 1920, height: 1080 });
  assert.deepEqual({ ...A.fitWithin(1, 1, 2000) }, { width: 1, height: 1 });
  assert.deepEqual({ ...A.fitWithin(0, 10, 2000) }, { width: 0, height: 0 });
});

test('planCompression keeps small whitelisted images and otherwise walks PNG, the JPEG ladder and 0.75x steps', () => {
  assert.equal(A.planCompression({ width: 1920, height: 1080, mime: 'image/png', bytes: 500_000 }).keep, true);
  assert.equal(A.planCompression({ width: 1920, height: 1080, mime: 'image/bmp', bytes: 500_000 }).keep, false, 'non-whitelisted types are re-encoded');
  assert.equal(A.planCompression({ width: 1920, height: 1080, mime: 'image/png', bytes: 1.2 * 1024 * 1024 }).keep, false, 'over 1.5MB of base64');

  const png = A.planCompression({ width: 4000, height: 3000, mime: 'image/png', bytes: 9_000_000 });
  assert.equal(png.keep, false);
  assert.deepEqual({ ...png.steps[0] }, { width: 2000, height: 1500, mime: 'image/png' });
  assert.deepEqual(png.steps.slice(1, 4).map((s) => [s.mime, s.quality, s.width]), [['image/jpeg', 0.85, 2000], ['image/jpeg', 0.75, 2000], ['image/jpeg', 0.6, 2000]]);

  const jpg = A.planCompression({ width: 4000, height: 3000, mime: 'image/jpeg', bytes: 6_000_000 });
  assert.equal(jpg.steps[0].mime, 'image/jpeg', 'opaque JPEG sources skip PNG');
  const edges = [...new Set(jpg.steps.map((s) => Math.max(s.width, s.height)))];
  assert.deepEqual(edges, [2000, 1500, 1125, 844]);
  assert.ok(edges.every((e) => e >= L.minEdge), 'the loop stops before the longest edge drops under 768');
  assert.ok(jpg.steps.every((s) => s.mime === 'image/jpeg'));

  const alpha = A.planCompression({ width: 2400, height: 1200, mime: 'image/webp', bytes: 4_000_000, hasAlpha: true });
  assert.equal(alpha.steps[0].mime, 'image/png');
  const gif = A.planCompression({ width: 3000, height: 3000, mime: 'image/gif', bytes: 3_000_000, animated: true });
  assert.equal(gif.keep, false);
});

test('frameTimes picks 4 to 8 frames in the middle of equal slices', () => {
  assert.deepEqual(A.frameTimes(5), [0.625, 1.875, 3.125, 4.375]);
  const t42 = A.frameTimes(42);
  assert.equal(t42.length, 5);
  assert.deepEqual(t42, [0, 1, 2, 3, 4].map((i) => Math.round(((i + 0.5) / 5) * 42 * 1000) / 1000));
  assert.equal(A.frameTimes(600).length, 8);
  assert.deepEqual(A.frameTimes(0), []);
  assert.deepEqual(A.frameTimes(NaN), []);
  assert.deepEqual(A.frameTimes(Infinity), []);
  assert.equal(A.posterTime(42), 1);
  assert.equal(A.posterTime(5), 0.5);
});

/** Produce wire-compatible frames with a controlled encoded length for budget boundaries. */
function frame(atSec: number, n = 10): Frame {
  return { atSec, mime: 'image/jpeg', dataBase64: 'A'.repeat(n) };
}

/** Give every live attachment its own identity, including repeated budget inputs. */
let serial = 0;
function ready(payload: Payload): Chip {
  return { ...payload, id: 'fixture-' + ++serial, status: 'ready' };
}

const img = (n = 10) => ready({ kind: 'image', name: 'a.png', mime: 'image/png', dataBase64: 'A'.repeat(n) });
const vid = (n = 10) => ready({ kind: 'video', name: 'v.mp4', mime: 'video/mp4', path: 'D:\\v.mp4', frames: [frame(1, n)] });
const file = (path = 'a.ts') => ready({ kind: 'file', path });

/** Reject a missing diagnostic before testing the specific budget message. */
function budgetError(items: Payload[], candidate: Payload): string {
  const reason = A.budget(items, candidate);
  assert.ok(reason, 'expected this attachment to exceed the budget');
  return reason;
}

test('budget enforces the per-message limits', () => {
  assert.equal(A.budget(Array.from({ length: 9 }, () => img()), img()), null);
  assert.match(budgetError(Array.from({ length: 10 }, () => img()), img()), /最多 10 个图片或视频/);
  assert.match(budgetError([vid(), vid()], vid()), /最多 2 个视频/);
  assert.equal(A.budget([vid()], vid()), null);
  const big = 5 * 1024 * 1024;
  assert.equal(A.budget([img(big), img(big)], img(3 * 1024 * 1024)), null);
  assert.match(budgetError([img(big), img(big)], img(4.5 * 1024 * 1024)), /总大小已达上限/);
  assert.match(budgetError([img(big), img(big)], vid(4.5 * 1024 * 1024)), /总大小已达上限/, 'video keyframes count toward the total');
  assert.match(budgetError(Array.from({ length: 20 }, (_, i) => file('f' + i)), file('x')), /最多 20 个附件/);
  assert.equal(A.budget(Array.from({ length: 19 }, (_, i) => file('f' + i)), file('x')), null);
});

test('toPayload strips front-end fields and refuses a video without a path', () => {
  const image = { ...img(), path: 'D:\\a.png', width: 10, height: 20, url: 'blob:x',
    file: new File([new Uint8Array(10)], 'a.png', { type: 'image/png' }),
    orig: { width: 10, height: 20, bytes: 10 }, id: 'att-1', sentUrl: 'blob:y' } satisfies Chip & { sentUrl: string };
  assert.deepEqual({ ...A.toPayload(image) }, { kind: 'image', name: 'a.png', mime: 'image/png', dataBase64: 'A'.repeat(10), path: 'D:\\a.png', width: 10, height: 20 });
  assert.deepEqual(Object.keys(A.toPayload(img())), ['kind', 'name', 'mime', 'dataBase64']);
  const frameWithExtra = { ...frame(1.5, 4), extra: 1 };
  const video = { id: 'att-2', kind: 'video', name: 'v.mp4', mime: 'video/mp4', path: 'D:\\v.mp4', sizeBytes: 5, durationSec: 12, poster: 'blob:p', videoUrl: 'blob:v', status: 'ready',
    frames: [frameWithExtra] } satisfies Chip & { poster: string; videoUrl: string };
  assert.deepEqual(JSON.parse(JSON.stringify(A.toPayload(video))), { kind: 'video', name: 'v.mp4', mime: 'video/mp4', path: 'D:\\v.mp4', sizeBytes: 5, durationSec: 12, frames: [{ atSec: 1.5, mime: 'image/jpeg', dataBase64: 'AAAA' }] });
  const caps: A.Caps = { ...vision, video: true, nativeVideoScope: 'destination' };
  const selected = { ...video, original: { scope: 'destination', dataBase64: 'AAAA' } };
  assert.match(A.chipTitle(selected, caps), /将发送原视频/);
  assert.deepEqual(A.toPayload(selected, caps).original, selected.original);
  assert.equal(A.toPayload(selected, { ...caps, nativeVideoScope: 'other' }).original, undefined);
  assert.equal(A.fitsOriginal('video/mp4', 1572864), true);
  assert.equal(A.fitsOriginal('video/mp4', 1572865), false);
  assert.equal(A.fitsOriginal('video/webm', 1024), false);
  assert.throws(() => A.toPayload({ ...video, path: '' }), /没有本地路径/);
  const fallback = { ...file('x'), fileKind: 'video', id: 'a' };
  assert.deepEqual({ ...A.toPayload(fallback) }, { kind: 'file', path: 'x' });
});

test('pasteFiles merges clipboard items and files without duplicates; screenshots get a dated name', async t => {
  const page = await mediaPage(t);
  const picked = await page.evaluate(() => {
    const shot = new File([new Uint8Array(10)], 'image.png', { type: 'image/png' });
    const other = new File([new Uint8Array(3)], 'b.png', { type: 'image/png' });
    const data = new DataTransfer(), all = new DataTransfer();
    data.items.add(shot);
    data.items.add('clipboard text', 'text/plain');
    // Preserve the original asymmetric fixture: the second file is only in the FileList.
    all.items.add(shot);
    all.items.add(other);
    Object.defineProperty(data, 'files', { value: all.files });
    const files = H.attach.pasteFiles(data);
    return {
      identities: [files[0] === shot, files[1] === other],
      metadata: files.map(file => [file.name, file.type, file.size]),
      empty: H.attach.pasteFiles(new DataTransfer()),
    };
  });
  assert.deepEqual(picked.identities, [true, true]);
  assert.deepEqual(picked.metadata, [['image.png', 'image/png', 10], ['b.png', 'image/png', 3]]);
  assert.deepEqual(picked.empty, []);
  assert.deepEqual(A.pasteFiles(null), []);
  assert.equal(A.pastedName(new Date(2026, 4, 12, 14, 3, 21), 'image/png'), '粘贴的图片 2026-05-12 14.03.21.png');
  assert.equal(A.pastedName(new Date(2026, 0, 2, 3, 4, 5), 'image/jpeg'), '粘贴的图片 2026-01-02 03.04.05.jpg');
  assert.equal(A.genericPasteName('image.png'), true);
  assert.equal(A.genericPasteName(''), true);
  assert.equal(A.genericPasteName('设计稿.png'), false);
});

test('blocked lists media only when the model is known not to take images', () => {
  const list = [img(), vid(), file()];
  assert.deepEqual(A.blocked(list, vision), []);
  assert.deepEqual(A.blocked(list, unknown), []);
  assert.deepEqual(A.blocked(list, blind), [list[0], list[1]]);
});

test('chip keyboard: arrows move, Delete/Backspace remove, Enter/Space preview, Esc and → past the end return to the input', () => {
  assert.deepEqual({ ...A.chipKey('ArrowLeft', 2, 3) }, { type: 'focus', index: 1 });
  assert.deepEqual({ ...A.chipKey('ArrowLeft', 0, 3) }, { type: 'focus', index: 0 });
  assert.deepEqual({ ...A.chipKey('ArrowRight', 0, 3) }, { type: 'focus', index: 1 });
  assert.deepEqual({ ...A.chipKey('ArrowRight', 2, 3) }, { type: 'input' });
  assert.deepEqual({ ...A.chipKey('Delete', 1, 3) }, { type: 'remove' });
  assert.deepEqual({ ...A.chipKey('Backspace', 1, 3) }, { type: 'remove' });
  assert.deepEqual({ ...A.chipKey('Enter', 1, 3) }, { type: 'preview' });
  assert.deepEqual({ ...A.chipKey(' ', 1, 3) }, { type: 'preview' });
  assert.deepEqual({ ...A.chipKey('Escape', 1, 3) }, { type: 'input' });
  assert.equal(A.chipKey('a', 1, 3), null);
  assert.equal(A.focusAfterRemove(0, 3), 0, 'the right neighbour takes the removed index');
  assert.equal(A.focusAfterRemove(2, 3), 1, 'the last chip falls back to the left');
  assert.equal(A.focusAfterRemove(0, 1), -1, 'no chips left: back to the input');
  assert.equal(A.backspaceToChip('', 0, 0, 2), true);
  assert.equal(A.backspaceToChip('abc', 0, 0, 2), true);
  assert.equal(A.backspaceToChip('abc', 1, 1, 2), false);
  assert.equal(A.backspaceToChip('abc', 0, 3, 2), false, 'a selection is deleted normally');
  assert.equal(A.backspaceToChip('', 0, 0, 0), false);
});

test('IME guard blocks composition keys and the Enter right after compositionend', async t => {
  const page = await mediaPage(t);
  /** Exercise Chromium's native keyCode and isComposing properties on the installed handler. */
  function blocked(init: Pick<KeyboardEvent, 'key' | 'keyCode' | 'isComposing'>,
    state: Parameters<typeof A.imeBlocks>[1], now: number) {
    return page.evaluate(({ init, state, now }) =>
      H.attach.imeBlocks(new KeyboardEvent('keydown', init), state, now), { init, state, now });
  }
  const st = { composing: false, compositionEndAt: 0 };
  assert.equal(await blocked({ key: 'Enter', isComposing: true, keyCode: 13 }, st, 1000), true);
  assert.equal(await blocked({ key: 'Enter', isComposing: false, keyCode: 229 }, st, 1000), true);
  assert.equal(await blocked({ key: 'Enter', isComposing: false, keyCode: 13 }, { composing: true, compositionEndAt: 0 }, 1000), true);
  assert.equal(await blocked({ key: 'Enter', isComposing: false, keyCode: 13 }, st, 1000), false);
  const after = { composing: false, compositionEndAt: 1000 };
  assert.equal(await blocked({ key: 'Enter', isComposing: false, keyCode: 13 }, after, 1010), true, 'Enter 10ms after compositionend');
  assert.equal(await blocked({ key: 'Enter', isComposing: false, keyCode: 13 }, after, 1000 + L.imeGraceMs), false);
  assert.equal(await blocked({ key: 'a', isComposing: false, keyCode: 65 }, after, 1005), false, 'only Enter is held back');
});

test('drag overlay text follows the MIME types and the model', () => {
  assert.equal(A.dragSummary(['image/png', 'image/jpeg'], vision).text, '松开以添加 2 张图片');
  assert.equal(A.dragSummary(['image/png'], vision).text, '松开以添加图片');
  assert.equal(A.dragSummary(['video/mp4'], vision).text, '松开以添加视频（将抽取关键帧）');
  const w = A.dragSummary(['image/png'], blind);
  assert.equal(w.warn, true);
  assert.match(w.text, /不支持图片.*文件路径引用/);
  assert.equal(A.dragSummary([''], vision).text, '松开以添加文件');
  assert.equal(A.dragSummary([], vision).text, '松开以添加文件');
  assert.equal(A.dragSummary(['image/png', 'application/pdf'], vision).text, '松开以添加 2 个文件');
});

test('bar text names the model and the waiting files', () => {
  assert.equal(A.barText('add', blind, ['screenshot.png', 'demo.mp4']), '当前模型「deepseek」不支持图片。screenshot.png、demo.mp4 可以作为文件路径引用，模型能用工具读取它们的路径。');
  assert.match(A.barText('add-nopath', blind, ['粘贴的图片.png']), /没有本地路径/);
  assert.equal(A.barText('blocked', blind, [], 3), '当前模型「deepseek」不支持图片，这条消息里的 3 个图片/视频附件不会发给模型。');
});

test('chip titles describe size, compression and keyframes', () => {
  assert.equal(A.chipTitle({ ...img(4 * 1024), name: '截图.png', width: 2000, height: 1500, orig: { width: 4032, height: 3024, bytes: 500_000 } }),
    '截图.png · 2000×1500 · 3 KB（已压缩，原图 4032×3024）');
  assert.match(A.chipTitle({ ...vid(), durationSec: 12, sizeBytes: 2 * 1024 * 1024, frames: [1, 2, 3, 4].map(at => frame(at)) }), /v\.mp4 · 0:12 · 2 MB（发送 4 张关键帧和本地路径）/);
  assert.match(A.chipTitle({ ...vid(), durationSec: 700, frames: [frame(1)] }), /帧间隔较大/);
  assert.equal(A.chipTitle(file('D:\\a.ts')), 'D:\\a.ts');
  assert.equal(A.formatDuration(3725), '1:02:05');
  assert.equal(A.formatBytes(1536), '2 KB');
});
