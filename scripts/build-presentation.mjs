// Explicit standalone Svelte build. Build the shared workspace separately from optional layout controls.
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve, join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../',import.meta.url));
const source = join(root,'presentation');
const modules = resolve(process.env.TRUTINA_UI_MODULES || join(source,'node_modules'));
const require = createRequire(join(modules,'entry.cjs'));
const { build } = require('esbuild');
const { compile } = require('svelte/compiler');
const manifest = JSON.parse(await readFile(join(source,'package.json'),'utf8'));
for (const [name,version] of Object.entries(manifest.devDependencies)) {
  const pkg=JSON.parse(await readFile(join(modules,name,'package.json'),'utf8'));
  if (pkg.version!==version) throw Error(name+' expected '+version);
}
const icons = await readFile(join(root,'workbench/ui.js'),'utf8');
const iconTable=icons.slice(icons.indexOf('const ICONS ='),icons.indexOf('function icon('));
for (const entry of ['presentation','workspace']) {
const layout=entry==='presentation';
const result = await build({
  absWorkingDir:root,entryPoints:[layout?'presentation/main.ts':'presentation/workspace.ts'],outfile:'workbench/'+entry+'.js',
  write:false, bundle:true,platform:'browser',format:'iife',target:'es2022',minify:true,
  nodePaths:[modules],conditions:['browser','production'],legalComments:'inline',
  banner:{js:layout?"/* Trutina · compiled local Svelte 5 client */\nif(new URLSearchParams(location.search).get('view')!=='legacy'){":"/* Trutina · compiled Svelte 5 workspace */",
          css:'/* Trutina · generated '+entry+' styles */'},
  footer:{js:layout?'}':''},
  plugins:[{name:'local-svelte',setup(builder) {
    // Refuse unknown glyphs instead of silently shipping the fallback circle.
    builder.onLoad({filter:/\.(svelte|ts)$/}, async ({path})=>{
      const text=await readFile(path,'utf8');
      for (const match of text.matchAll(/\.icon\(['"]([\w-]+)['"]/g)) {
        if (!new RegExp("(?:^|[\\s,])['\"]?"+match[1]+"['\"]?\\s*:","m").test(iconTable))
          throw Error('Missing workbench icon '+match[1]);
      }
      if (!path.endsWith('.svelte')) return {contents:text,loader:'ts'};
      const compiled=compile(text,{filename:basename(path),generate:'client',runes:true,dev:false});
      if (compiled.warnings.length) throw Error(compiled.warnings.map(w=>w.message).join('\n'));
      return {contents:compiled.js.code,loader:'js'};
    });
  }}]
});
const expected = new Set([entry+'.js',entry+'.css']);
for (const file of result.outputFiles) {
  if (!expected.delete(basename(file.path))) throw Error('Unexpected output: '+file.path);
  if (process.argv.includes('--check')) {
    if (!(await readFile(file.path)).equals(file.contents)) throw Error('Stale asset: '+file.path);
  } else await writeFile(file.path,file.contents);
  console.log(basename(file.path),file.contents.length,'bytes');
}
if (expected.size) throw Error('Missing '+[...expected].join(', '));
}
