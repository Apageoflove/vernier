import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { detectEncoding, fileEncoding, fileEncodingAsync } from '../../src/chat/encoding.ts';

test('a UTF-8 BOM does not hide invalid bytes in the payload', () => {
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  assert.equal(detectEncoding(Buffer.concat([bom, Buffer.from('中文')])).utf8, true);
  assert.equal(detectEncoding(Buffer.concat([bom, Buffer.from([0xff])])).utf8, false);
});

test('an incomplete character at EOF differs from one split by the sample boundary', () => {
  const dir = mkdtempSync(join(tmpdir(), 'encoding-boundary-'));
  try {
    const path = join(dir, 'sample.txt');
    const prefix = Buffer.alloc(256 * 1024 - 1, 0x61);
    writeFileSync(path, Buffer.concat([prefix, Buffer.from([0xe4])]));
    assert.equal(fileEncoding(path)?.utf8, false);
    writeFileSync(path, Buffer.concat([prefix, Buffer.from('中')]));
    assert.equal(fileEncoding(path)?.utf8, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('all entry points validate the full input before reporting it safe to edit', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'encoding-full-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'fixture');
  const prefix = Buffer.alloc(2 * 256 * 1024 - 1, 0x61);
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const le = Buffer.from('Hello World 中文', 'utf16le');
  const be = Buffer.from(le).swap16();
  const fixtures: [string, Buffer, string][] = [
    ['empty', Buffer.alloc(0), 'utf-8'],
    ['long ASCII', prefix, 'utf-8'],
    ['late GBK pair split across chunks', Buffer.concat([prefix, Buffer.from([0xd6, 0xd0])]), 'gb18030'],
    ['late incomplete GBK pair', Buffer.concat([prefix, Buffer.from([0xd6])]), 'unknown'],
    ['late UTF-8 split across chunks', Buffer.concat([prefix, Buffer.from('中')]), 'utf-8'],
    ['late invalid byte', Buffer.concat([prefix, Buffer.from([0xff])]), 'unknown'],
    ['invalid after BOM and long prefix', Buffer.concat([bom, prefix, Buffer.from([0xd6, 0xd0])]), 'unknown'],
    ['UTF-16 LE', le, 'utf-16le'], ['UTF-16 BE', be, 'utf-16be'],
    ['UTF-16 LE BOM', Buffer.concat([Buffer.from([0xff, 0xfe]), le]), 'utf-16le'],
    ['UTF-16 BE BOM', Buffer.concat([Buffer.from([0xfe, 0xff]), be]), 'utf-16be'],
    ['all NUL', Buffer.alloc(300000), 'unknown'],
    ['late embedded NUL', Buffer.concat([prefix, Buffer.from([0, 1, 2])]), 'unknown'],
  ];
  for (const [label, buffer, encoding] of fixtures) {
    writeFileSync(path, buffer);
    const expected = { encoding, utf8: encoding === 'utf-8' };
    assert.deepEqual(detectEncoding(buffer), expected, label);
    assert.deepEqual(fileEncoding(path), expected, label);
    assert.deepEqual(await fileEncodingAsync(path), expected, label);
  }
  assert.equal(fileEncoding(join(dir, 'missing')), null);
  assert.equal(await fileEncodingAsync(join(dir, 'missing')), null);
});

test('attachment prefixes can end mid-character while complete inputs must flush decoder state', () => {
  const prefix = Buffer.from([0xe4]);
  assert.equal(detectEncoding(prefix, true).encoding, 'utf-8');
  assert.equal(detectEncoding(prefix).encoding, 'unknown');
});
