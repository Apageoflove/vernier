// Build only the two local isolated-plugin resources, or check them without touching disk.
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve, join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
const source=join(root,'presentation');
const modules=resolve(process.env.TRUTINA_UI_MODULES||join(source,'node_modules'));
const require=createRequire(join(modules,'entry.cjs'));
const manifest=JSON.parse(await readFile(join(source,'package.json'),'utf8'));
for(const [name,version] of Object.entries(manifest.devDependencies)){
  const pkg=JSON.parse(await readFile(join(modules,name,'package.json'),'utf8'));
  if(pkg.version!==version) throw Error(name+' expected '+version);
}
const {build}=require('esbuild');
const {compile}=require('svelte/compiler');
const result=await build({
  absWorkingDir:root,entryPoints:['presentation/library-main.ts'],outfile:'workbench/isolated-plugins.js',
  write:false,bundle:true,platform:'browser',format:'iife',target:'es2022',minify:true,
  nodePaths:[modules],conditions:['browser','production'],legalComments:'inline',
  banner:{js:'/* Trutina · on-demand isolated plugin library */',css:'/* Trutina · generated from library-theme.css */'},
  plugins:[{name:'isolated-svelte',
    /** Fail before publication on any Svelte accessibility or compiler warning. */
    setup(builder){
      builder.onLoad({filter:/\.svelte$/},async({path})=>{
        const compiled=compile(await readFile(path,'utf8'),{filename:basename(path),generate:'client',runes:true,dev:false});
        if(compiled.warnings.length) throw Error(compiled.warnings.map(w=>w.message).join('\n'));
        return {contents:compiled.js.code,loader:'js'};
      });
    }
  }]
});
const targets=['isolated-plugins.css','isolated-plugins.js'];
if(result.outputFiles.map(file=>basename(file.path)).sort().join()!==targets.join()) throw Error('Unexpected build output');
for(const file of result.outputFiles){
  if(process.argv.includes('--check')){
    if(!(await readFile(file.path)).equals(file.contents)) throw Error('Stale asset: '+file.path);
  }else await writeFile(file.path,file.contents);
  console.log(basename(file.path),file.contents.length,'bytes');
}
