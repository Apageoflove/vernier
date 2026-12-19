// Safe, read-back-verified local build I/O and a dependency-free packed ASAR writer.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

/** Content hashes use lowercase hex everywhere, including the boot contract. */
export function sha(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

// Changing either compiled input also changes the four-script builder identity.
export const verifierPins = Object.freeze({
  source: 'ba9affbe10c1ba5d42c4e1f3d87693ffd327d8330a054e3bdb2b0aab8f92b757',
  executable: 'b9a00670a25b5340bc24342f458e7397b0d3879129d6d3e14c105dc0f98ab977',
});

/** The CLR must see exactly one executable, with no .config, .local or private assemblies. */
export function checkVerifierFiles(source, bin, pins) {
  directory(bin);
  const exe = child(bin, 'VerifiedPackage.exe');
  if (fs.readdirSync(bin).join('|') !== 'VerifiedPackage.exe') throw new Error('unexpected verifier files');
  if (sha(readBytes(source, 1024 * 1024)) !== pins.source || sha(readBytes(exe, 1024 * 1024)) !== pins.executable) {
    throw new Error('verifier trust mismatch');
  }
  return exe;
}

/** Supply caller-authenticated SHA-256 values over stdin, never a candidate-provided manifest path. */
export function checkVerifiedPackage(root, files, invoke) {
  const names = new Set(), folders = new Set();
  let bytes = 0;
  const input = files.map(({ name, hash, size }) => {
    if (typeof name !== 'string' || !name.isWellFormed() || /[\x00-\x1f]/.test(name) ||
        !Number.isSafeInteger(size) || size < 0 || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash) ||
        names.has(name.toLowerCase())) throw new Error('unsafe package entry');
    child(root, name);
    names.add(name.toLowerCase());
    for (let i = name.indexOf('/'); i >= 0; i = name.indexOf('/', i + 1)) folders.add(name.slice(0, i));
    bytes += size;
    return hash + '\t' + size + '\t' + name + '\n';
  }).join('');
  if (!files.length || !Number.isSafeInteger(bytes)) throw new Error('unsafe package inventory');
  if (invoke([root, '10'], input) !== 'OK ' + files.length + ' ' + folders.size + ' ' + bytes + '\r\n') {
    throw new Error('damaged generation: verifier result mismatch');
  }
}

/** A native fault is never permission to rebuild. Only a completed, safe inventory may report damage. */
export function verifierReply(result, instances = false) {
  if (result.error) throw result.error;
  if (!instances && result.status === 2 && !result.signal && result.stdout === '' && result.stderr === 'MISMATCH\r\n') {
    throw Object.assign(new Error('damaged generation'), { code: 'PACKAGE_CONTENT' });
  }
  if (result.signal || result.status !== 0 || result.stderr) {
    throw new Error(instances ? 'running process verification failed' : 'package verifier failed');
  }
  return result.stdout;
}

/** Reject partial, duplicate or malformed rows instead of treating an enumeration failure as no desktop. */
export function verifiedInstances(invoke) {
  const lines = invoke(['instances'], '').split('\n');
  const header = lines.shift();
  if (lines.pop() !== '' || lines.pop() !== 'END' || header !== 'INSTANCES ' + lines.length) {
    throw new Error('incomplete process enumeration');
  }
  const seen = new Set();
  return lines.map(line => {
    const match = /^([1-9]\d*)\t([01])\t([A-Za-z0-9+/]+=*)$/.exec(line);
    if (!match) throw new Error('invalid process row');
    const pid = Number(match[1]), image = Buffer.from(match[3], 'base64').toString('utf8');
    if (!Number.isSafeInteger(pid) || seen.has(pid) || Buffer.from(image).toString('base64') !== match[3] ||
        !/^[a-z]:\\/i.test(image) || /[\x00-\x1f]/.test(image) || path.win32.normalize(image) !== image ||
        path.win32.basename(image).toLowerCase() !== 'trutina.exe') throw new Error('invalid process identity');
    seen.add(pid);
    return { pid, path: image, visible: match[2] === '1' };
  });
}

/** Validate portable path components before passing them to Windows APIs. */
export function child(root, name) {
  if (!name || name.split('/').some(part => !part || /[. ]$|[\\:\0]|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part))) {
    throw new Error('unsafe relative path: ' + name);
  }
  return path.join(root, name);
}

/** Return null only for missing paths. Access failures must never mean absent. */
export function stat(file) {
  return fs.lstatSync(file, { bigint: true, throwIfNoEntry: false }) ?? null;
}

/** Reject links, devices, hard links and unexpected redirections. */
function check(file, dir, info = stat(file)) {
  if (!info || (dir ? !info.isDirectory() : !info.isFile() || info.nlink !== 1n) ||
      path.relative(file, fs.realpathSync.native(file)) !== '') {
    throw new Error('unsafe link or file type: ' + file);
  }
  return info;
}

/** Validate each ancestor before creating or following the next one. */
export function directory(root, create = false) {
  if (!path.isAbsolute(root) || root !== path.resolve(root)) throw new Error('unsafe directory: ' + root);
  let current = path.parse(root).root;
  for (const part of root.slice(current.length).split(path.sep).filter(Boolean)) {
    current = child(current, part);
    if (create && !stat(current)) fs.mkdirSync(current);
    const info = stat(current);
    if (!info?.isDirectory()) throw new Error('unsafe directory link: ' + current);
  }
  return check(root, true);
}

/** Create a verified, link-free output path. */
export function makeDirectory(root) {
  directory(root, true);
  return root;
}

/** Refuse inode swaps and same-sized edits during reads. */
function same(file, before, after) {
  for (const key of ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs']) {
    if (before[key] !== after[key]) throw new Error('changed during I/O: ' + file);
  }
}

// Copy in bounded chunks so the Electron executable and model never fill memory.
const chunk = Buffer.allocUnsafe(1024 * 1024);

/** Validate the open handle against the path on both sides of the read. */
function consume(file, sink, limit = Infinity) {
  const before = check(file, false);
  if (before.size > limit) throw new Error('oversize file: ' + file);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    same(file, before, fs.fstatSync(fd, { bigint: true }));
    const hash = createHash('sha256');
    let size = 0;
    while (size < Number(before.size)) {
      const n = fs.readSync(fd, chunk, 0, Math.min(Number(before.size) - size, chunk.length));
      if (!n) throw new Error('changed during read: ' + file);
      const bytes = chunk.subarray(0, n);
      hash.update(bytes);
      sink?.(bytes);
      size += n;
    }
    same(file, before, fs.fstatSync(fd, { bigint: true }));
    same(file, before, check(file, false));
    return { size, hash: hash.digest('hex') };
  } finally {
    fs.closeSync(fd);
  }
}

/** Read one independently pinned file. */
export function digestFile(file) {
  directory(path.dirname(file));
  return consume(file);
}

/** Bound in-memory reads for metadata, receipts and the small desktop shell. */
export function readBytes(file, limit = 32 * 1024 * 1024) {
  directory(path.dirname(file));
  const buffers = [];
  consume(file, bytes => buffers.push(Buffer.from(bytes)), limit);
  return Buffer.concat(buffers);
}

/** Walk in a stable order, checking each directory for replacement or mutation. */
export function scan(root, include = () => true, progress) {
  directory(root);
  const entries = [];
  const notify = progress && (bytes => progress(bytes.length));
  /** Excluded subtrees are never traversed. */
  function walk(dir, prefix) {
    const before = check(dir, true);
    for (const part of fs.readdirSync(dir).sort()) {
      const name = prefix + part;
      if (!include(name)) continue;
      const file = child(dir, part);
      if (stat(file)?.isDirectory()) walk(file, name + '/');
      else entries.push({ name, ...consume(file, notify) });
    }
    same(dir, before, check(dir, true));
  }
  walk(root, '');
  return entries;
}

/** New files only. Flush, close and re-read before they may be referenced. */
function createVerified(file, expected, produce) {
  makeDirectory(path.dirname(file));
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    same(file, opened, check(file, false));
    produce(bytes => {
      if (fs.writeSync(fd, bytes) !== bytes.length) throw new Error('short write: ' + file);
    });
    fs.fsyncSync(fd);
    const final = fs.fstatSync(fd, { bigint: true });
    if (final.dev !== opened.dev || final.ino !== opened.ino) throw new Error('changed output: ' + file);
    same(file, final, check(file, false));
  } finally {
    fs.closeSync(fd);
  }
  if (consume(file).hash !== expected) throw new Error('read-back mismatch: ' + file);
}

/** Write metadata or a packed shell once. */
export function writeOnce(file, bytes) {
  createVerified(file, sha(bytes), write => write(Buffer.from(bytes)));
}

/** Stream only bytes matching the earlier snapshot into this generation. */
export function copyEntry(source, target, entry, progress) {
  const input = child(source, entry.name);
  directory(path.dirname(input));
  createVerified(child(target, entry.name), entry.hash, write => {
    const actual = consume(input, bytes => {
      write(bytes);
      progress?.(bytes.length);
    });
    if (actual.hash !== entry.hash) throw new Error('input changed: ' + input);
  });
}

/** Chromium Pickles carry a padded payload size, then a length-prefixed UTF-8 JSON header. */
export function packAsar(entries) {
  const files = Object.create(null);
  const bodies = [];
  let offset = 0;
  for (const [name, bytes] of entries) {
    child('.', name);
    const parts = name.split('/');
    const leaf = parts.pop();
    let folder = files;
    for (const part of parts) folder = (folder[part] ??= { files: Object.create(null) }).files;
    if (folder[leaf]) throw new Error('duplicate ASAR path: ' + name);
    const blockSize = 4194304;
    const blocks = [];
    for (let i = 0; i < bytes.length; i += blockSize) blocks.push(sha(bytes.subarray(i, i + blockSize)));
    folder[leaf] = { size: bytes.length, offset: String(offset),
      integrity: { algorithm: 'SHA256', hash: sha(bytes), blockSize, blocks } };
    bodies.push(bytes);
    offset += bytes.length;
  }
  const json = Buffer.from(JSON.stringify({ files }));
  const header = Buffer.alloc(16 + Math.ceil(json.length / 4) * 4);
  header.writeUInt32LE(4, 0);
  header.writeUInt32LE(header.length - 8, 4);
  header.writeUInt32LE(header.length - 12, 8);
  header.writeUInt32LE(json.length, 12);
  json.copy(header, 16);
  return Buffer.concat([header, ...bodies]);
}
