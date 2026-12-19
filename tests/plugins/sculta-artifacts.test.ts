// Tiny synthetic artifacts let the offline guard run with no installed engine.
import assert from 'node:assert/strict';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { validateGlb, validatePng } from '../../src/plugins/sculta-artifacts.ts';

/** Assemble minimal binary glTF with a single triangle and bounded embedded buffers. */
function mesh(extra: object = {}, badIndex = false) {
  const json = JSON.stringify({
    asset: { version: '2.0', extras: { sculta_unit: 'mm', sculta_version: '0.4.6' } },
    buffers: [{byteLength: 42}], bufferViews: [{buffer: 0, byteOffset: 0, byteLength: 36}, {buffer: 0, byteOffset: 36, byteLength: 6}],
    accessors: [{type: 'VEC3', componentType: 5126, count: 3, bufferView: 0}, {type: 'SCALAR', componentType: 5123, count: 3, bufferView: 1}],
    meshes: [{ primitives: [{mode: 4, attributes: {POSITION: 0}, indices: 1}] }], nodes: [{mesh: 0}], scene: 0, scenes: [{nodes:[0]}], ...extra
  });
  const len = Math.ceil(json.length / 4) * 4;
  const b = Buffer.alloc(28 + len + 44);
  b.write('glTF'); b.writeUInt32LE(2, 4); b.writeUInt32LE(b.length, 8);
  b.writeUInt32LE(len, 12); b.write('JSON', 16); b.write(json.padEnd(len), 20);
  b.writeUInt32LE(44, 20 + len); b.write('BIN\0', 24 + len);
  b.writeFloatLE(1, 28 + len + 12); b.writeFloatLE(1, 28 + len + 28);
  b.writeUInt16LE(1, 28 + len + 38); b.writeUInt16LE(badIndex ? 3 : 2, 28 + len + 40);
  return b;
}

test('GLB rejects malformed chunks, external/embedded URIs, malformed mesh and unbounded nodes', () => {
  validateGlb(mesh(), 'mm');
  for (const bad of [mesh().subarray(2), mesh({buffers:[{uri:'https://invalid', byteLength:42}]}),
    mesh({images:[{uri:'data:...'}]}), mesh({nodes:Array(300).fill({mesh:0})}), mesh({nodes:[{mesh:1}]}),
    mesh({extensions:{boolean_approximate:true}}), mesh({}, true), mesh({accessors:[]})])
    assert.throws(() => validateGlb(bad, 'mm'));
  assert.throws(() => validateGlb(mesh(), 'cm'));
});

/** Build a valid PNG chunk so checksum and size failures are independent. */
function chunk(type: string, bytes: Buffer) {
  const b = Buffer.alloc(12 + bytes.length);
  b.writeUInt32BE(bytes.length); b.write(type, 4); bytes.copy(b, 8);
  b.writeUInt32BE(crc32(b.subarray(4, -4)), b.length - 4);
  return b;
}

test('PNG requires a complete, checksummed RGB image with the exact render size and inflate bound', () => {
  const h = Buffer.from('00000080000000800802000000', 'hex');
  const png = (n: number) => Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'), chunk('IHDR', h),
    chunk('IDAT', deflateSync(Buffer.alloc(n))), chunk('IEND', Buffer.alloc(0))]);
  const good = png(128 * 385);
  validatePng(good, 128);
  assert.throws(() => validatePng(good, 256));
  assert.throws(() => validatePng(png(128 * 386), 128));
  assert.throws(() => validatePng(good.subarray(0, -12), 128));
  good[30] = good[30]! ^ 1;
  assert.throws(() => validatePng(good, 128));
});
