// Explicit offline build of an isolated, content-pinned test dependency from reviewed local sources.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const [source, zod, esbuild, output] = process.argv.slice(2).map(p => resolve(p));
if (!output || !/^E:[\\/]/i.test(output)) throw Error('expected reference root, zod, esbuild and absolute E: output');

/** Refuse mismatched local packages before running any build tool. */
function verify(dir, name, version) {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  if (pkg.name !== name || pkg.version !== version) throw Error('offline dependency mismatch: ' + name);
}
verify(zod, 'zod', '4.4.3');
verify(esbuild, 'esbuild', '0.28.2');
const alias = { zod: join(zod, 'index.js') };
for (const name of ['core', 'patterns', 'plan', 'runtime']) {
  const dir = join(source, 'packages', 'orchestral-' + name);
  verify(dir, '@orchestral/' + name, '0.6.0');
  alias['@orchestral/' + name] = join(dir, 'src/index.ts');
  if (name === 'core') alias['@orchestral/core/routing'] = join(dir, 'src/routing.ts');
}
const { buildSync } = createRequire(import.meta.url)(esbuild);
const result = buildSync({
  stdin: { contents: [
    "export { nextJobState, mintNext, PatternRegistry } from '@orchestral/core'",
    "export { createDefaultCapabilityRouter } from '@orchestral/core/routing'",
    "export { createTextToVideoPattern } from '@orchestral/patterns'",
    "export { InlineRuntime } from '@orchestral/runtime'",
  ].join('\n'), resolveDir: source },
  alias, platform: 'node', target: 'node24', format: 'esm', bundle: true,
  treeShaking: true, metafile: true, write: false, legalComments: 'inline',
  banner: { js: '// Offline Orchestral subset bundled for Trutina. See accompanying license and notice.' },
});
const bytes = result.outputFiles[0].contents;
const hash = data => createHash('sha256').update(data).digest('hex');
const sources = {};
for (const path of Object.keys(result.metafile.inputs)) {
  if (path === '<stdin>') continue;
  const full = resolve(path);
  const home = [source, zod].find(p => full.startsWith(join(p, '/')));
  if (!home) throw Error('unapproved dependency');
  sources[(home === zod ? 'zod' : 'orchestral') + full.slice(home.length).replaceAll('\\', '/')] = hash(readFileSync(full));
}
const receipt = { version: '0.6.0', zod: '4.4.3', esbuild: '0.28.2', sha256: hash(bytes), sources };
/** A rebuild may verify the same bytes, never replace another installation. */
function save(path, data) {
  try { writeFileSync(path, data, { flag: 'wx' }); }
  catch (err) {
    if (err.code !== 'EEXIST' || hash(readFileSync(path)) !== hash(data)) throw err;
  }
}
save(output, bytes);
save(output + '.json', JSON.stringify(receipt, null, 2));
for (const file of ['LICENSE', 'NOTICE', 'packages/orchestral-patterns/CREDITS.md']) {
  save(output + '.' + file.split('/').at(-1), readFileSync(join(source, file)));
}
save(output + '.zod-LICENSE', readFileSync(join(zod, 'LICENSE')));
console.log(receipt.sha256);
