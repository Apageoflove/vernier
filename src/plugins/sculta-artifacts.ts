// Validate only the self-contained, uncompressed Sculta GLB and CPU preview subset.
import { crc32, inflateSync } from 'node:zlib';
import type { ScultaUnit } from './sculta-checks.ts';

/** Reject an invalid bounded artifact before handing it to a viewer or the host ledger. */
function requireValid(ok: unknown): asserts ok {
  if (!ok) throw Error('invalid_artifact');
}

/** Check the PNG container, actual dimensions, checksums and bounded decoded scanlines. */
export function validatePng(bytes: Buffer, size: number) {
  requireValid(Number.isInteger(size) && size >= 128 && size <= 1024 && bytes.length <= 5 * 1024 * 1024
    && bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a');
  const chunks: Buffer[] = [];
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const n = bytes.readUInt32BE(offset);
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    const end = offset + 8 + n;
    requireValid(end + 4 <= bytes.length && crc32(bytes.subarray(offset + 4, end)) === bytes.readUInt32BE(end));
    const data = bytes.subarray(offset + 8, end);
    if (offset === 8) {
      requireValid(type === 'IHDR' && n === 13 && data.readUInt32BE() === size && data.readUInt32BE(4) === size
        && data.subarray(8).toString('hex') === '0802000000');
    } else if (type === 'IDAT' && chunks.length < 1024) chunks.push(data);
    else {
      requireValid(type === 'IEND' && !n && end + 4 === bytes.length);
      const stride = size * 3 + 1;
      const rgb = inflateSync(Buffer.concat(chunks), { maxOutputLength: size * stride });
      requireValid(rgb.length === size * stride);
      for (let i = 0; i < rgb.length; i += stride) requireValid(rgb[i]! <= 4);
      return;
    }
    offset = end + 4;
  }
  throw Error('invalid_png');
}

/** Accept only the pinned generator's dense, aligned, embedded geometry buffers. */
export function validateGlb(b: Buffer, unit: ScultaUnit) {
  requireValid(b.length >= 32 && b.length <= 32 * 1024 * 1024 && b.toString('latin1', 0, 4) === 'glTF'
    && b.readUInt32LE(4) === 2 && b.readUInt32LE(8) === b.length && b.toString('latin1', 16, 20) === 'JSON');
  const n = b.readUInt32LE(12);
  const start = 28 + n;
  requireValid(n <= 1024 * 1024 && n % 4 === 0 && start < b.length && b.toString('latin1', start - 4, start) === 'BIN\0'
    && b.readUInt32LE(start - 8) === b.length - start && b.length % 4 === 0);
  const doc = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(b.subarray(20, start - 8)), (key, value) => {
    requireValid(!/^(?:uri|images|textures|extensions\w*|sparse|children|skins|animations|targets|byteStride|__proto__)$/iu.test(key)
      && (key !== 'boolean_approximate' || value === false) && (typeof value !== 'number' || Number.isFinite(value)));
    return value;
  });
  const bin = b.subarray(start);
  const length = doc.buffers?.[0]?.byteLength;
  requireValid(doc.asset?.version === '2.0' && doc.asset.extras?.sculta_version === '0.4.6'
    && doc.asset.extras.sculta_unit === unit && Array.isArray(doc.buffers) && doc.buffers.length === 1
    && Number.isInteger(length) && length <= bin.length && length > bin.length - 4);
  const {nodes, meshes, accessors, bufferViews} = doc;
  for (const list of [nodes, meshes, accessors, bufferViews])
    requireValid(Array.isArray(list) && list.length && list.length <= 1024);
  requireValid(nodes.length <= 128 && meshes.length <= 128 && doc.scene === 0 && doc.scenes?.length === 1
    && doc.scenes[0].nodes?.length === nodes.length);
  for (const [i, node] of nodes.entries()) {
    const meta = node.extras?.sculta;
    requireValid(doc.scenes[0].nodes[i] === i && Number.isInteger(node.mesh) && meshes[node.mesh]
      && (!meta || (meta.watertight === true && meta.non_manifold_edges === 0)));
  }
  let vertices = 0, budget = 0;
  const used = new Set<number>();
  /** Resolve an accessor only after validating its type, full bounds and cumulative work. */
  function accessor(id: number, type: string) {
    const a = accessors[id];
    requireValid(Number.isInteger(id) && a && a.type === type && Number.isInteger(a.count) && a.count > 0
      && Number.isInteger(a.bufferView) && (a.byteOffset ?? 0) === 0);
    const view = bufferViews[a.bufferView];
    const offset = view?.byteOffset ?? 0;
    const width = type === 'SCALAR' ? (a.componentType === 5123 ? 2 : 4) : type === 'VEC3' ? 12 : 8;
    requireValid((type === 'SCALAR' ? [5123, 5125].includes(a.componentType) : a.componentType === 5126)
      && view?.buffer === 0 && Number.isInteger(offset) && offset >= 0 && offset % (width === 2 ? 2 : 4) === 0
      && view.byteLength === a.count * width && offset + view.byteLength <= length);
    budget += view.byteLength;
    requireValid(budget <= 32 * 1024 * 1024);
    used.add(id);
    if (type !== 'SCALAR') {
      for (let j = offset; j < offset + view.byteLength; j += 4) requireValid(Number.isFinite(bin.readFloatLE(j)));
    }
    return {count: Number(a.count), offset: Number(offset), width};
  }
  for (const mesh of meshes) {
    requireValid(Array.isArray(mesh.primitives) && mesh.primitives.length === 1);
    const p = mesh.primitives[0];
    requireValid(p.mode === 4);
    const count = accessor(p.attributes.POSITION, 'VEC3').count;
    vertices += count;
    requireValid(vertices <= 500000 && count >= 3);
    for (const [name, id] of Object.entries(p.attributes)) {
      if (name === 'POSITION') continue;
      requireValid((name === 'NORMAL' || name === 'TEXCOORD_0')
        && accessor(id as number, name === 'NORMAL' ? 'VEC3' : 'VEC2').count === count);
    }
    const ix = accessor(p.indices, 'SCALAR');
    requireValid(ix.count % 3 === 0 && ix.count <= 3000000);
    for (let j = 0; j < ix.count; j++) requireValid(bin.readUIntLE(ix.offset + j * ix.width, ix.width) < count);
  }
  requireValid(used.size === accessors.length);
}
