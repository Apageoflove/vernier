import fs from 'node:fs';
import path from 'node:path';

/** Account for large exFAT allocation units and directory entries before creating
 * an unsealed generation. A sealed launch never needs another package's space. */
export function generationSpace(files, volume) {
  const { bsize, bavail } = volume;
  if (typeof bsize !== 'bigint' || bsize <= 0n || typeof bavail !== 'bigint' || bavail < 0n)
    throw new Error('cannot establish free space for local package');
  let bytes = 0n;
  const folders = new Set(['']);
  for (const {name, size} of files) {
    if (typeof name !== 'string' || !Number.isSafeInteger(size) || size < 0) throw new Error('invalid package entry');
    bytes += (BigInt(size) + bsize - 1n) / bsize * bsize;
    for (let i = name.indexOf('/'); i >= 0; i = name.indexOf('/', i + 1)) folders.add(name.slice(0, i));
  }
  const allocated = bytes + BigInt(folders.size) * bsize;
  // Keep a shared reserve for the running application, manifests and unrelated work.
  const reserve = 8n * 1024n ** 3n;
  const required = reserve + allocated + (allocated + 3n) / 4n;
  const free = bsize * bavail;
  return { allocated, free, reserve, required, fits: free >= required };
}

/** Preflight only; never clear the volume or mint a trust decision. */
export function requireSpace(destination, entries) {
  const quote = generationSpace(entries, fs.statfsSync(destination, {bigint:true}));
  if (!quote.fits) throw new Error('本地构建空间不足，需 ' + quote.required + ' 字节，可用 ' + quote.free + ' 字节，未自动清理');
  return quote;
}

/** Measure metadata only. The sealed builder remains responsible for verifying every byte.
 * Count a full generation for resume as well: existing files may fail its integrity check. */
export function checkBuildSpace({base, source, store}) {
  const entries = [];
  function walk(dir, prefix, runtime) {
    const root = fs.lstatSync(dir);
    if (!root.isDirectory() || root.isSymbolicLink()) throw new Error('unsafe build input directory');
    for (const name of fs.readdirSync(dir)) {
      if (!runtime && /^(?:\.git|node_modules|tests?|dist|win-unpacked)$/i.test(name)) continue;
      const full = path.join(dir,name);
      const st = fs.lstatSync(full);
      if (st.isDirectory() && !st.isSymbolicLink()) walk(full, prefix + name + '/',runtime);
      else if (st.isFile()) entries.push({name:prefix + name, size:st.size});
      else throw new Error('unexpected build input type');
    }
  }
  // These callers have already checked the real base and destination against the operator paths.
  walk(base,'',true);
  for (const folder of ['src','workbench','desktop']) walk(path.join(source,folder),folder+'/',false);
  entries.push({name:'package.json',size:fs.statSync(path.join(source,'package.json')).size});
  return requireSpace(store,entries);
}
