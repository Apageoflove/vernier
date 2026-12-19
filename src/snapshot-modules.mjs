// Read-only desktop ESM accelerator. Keep module identities and the native CommonJS loader intact.
import {registerHooks} from 'node:module';
import {lstatSync,readFileSync,realpathSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {inflateRawSync} from 'node:zlib';
/** Map only source code under the packaged runtime. Do not intercept native modules or data. */
export function scoped(path){
 return typeof path==='string'&&/^(?:harness\/src|pi-agent\/npm-global\/node_modules)\/[\w@.+/-]+\.(?:m?js|ts)$/.test(path)
   &&path.split('/').every(s=>s&&s!=='.'&&s!=='..')&&!path.endsWith('.d.ts');
}
/** Build isolated indices. An incomplete or ambiguous graph cannot serve a partial startup. */
export function validateArchive(a){
 if(a?.format!==1||a.node!==process.versions.node||!Array.isArray(a.files)||!Array.isArray(a.routes)||a.files.length<1)throw Error('Invalid snapshot version');
 const modules=new Map(),routes=new Map();
 for(const [path,code] of a.files){
   if(!scoped(path)||modules.has(path)||typeof code!=='string')throw Error('Invalid module');
   modules.set(path,code);
 }
 for(const [from,spec,to] of a.routes){
   if(!modules.has(from)||!modules.has(to)||typeof spec!=='string'||!spec||spec.includes(':')||spec.includes('\0'))throw Error('Invalid edge');
   const key=from+'\0'+spec;
   if(routes.has(key)&&routes.get(key)!==to)throw Error('Ambiguous edge');
   routes.set(key,to);
 }
 return {modules,routes};
}
/** Load a sealed artifact, never a writable cache or a caller-selected file. */
export function activate(base,bytes,digest){
 if(!/^[a-f0-9]{64}$/.test(digest)||createHash('sha256').update(bytes).digest('hex')!==digest)throw Error('Module seal mismatch');
 const {modules,routes}=validateArchive(JSON.parse(inflateRawSync(bytes,{maxOutputLength:96*1024*1024})));
 const root=pathToFileURL(resolve(base)).href+'/';
 const cache=new Map([...modules].map(([name,source])=>[root+name,source]));
 const edges=new Map([...routes].map(([key,path])=>[root+key,root+path]));
 return registerHooks({
   resolve(spec,c,next){
     if(c.parentURL&&c.importAttributes?.type===undefined&&c.conditions.includes('import')&&!c.conditions.includes('require')){
       const url=edges.get(c.parentURL+'\0'+spec);
       if(url)return {url,format:'module',shortCircuit:true};
     }
     return next(spec,c);
   },
   load(url,c,next){
     if(cache.has(url)&&c.format!=='commonjs'&&!c.importAttributes?.type)return {format:'module',source:cache.get(url),shortCircuit:true};
     return next(url,c);
   }
 });
}
const pin=process.env.TRUTINA_MODULE_SEAL;
if(pin){
 delete process.env.TRUTINA_MODULE_SEAL;
 const id=process.env.TRUTINA_BUILD_ID;
 if(process.env.HARNESS_DESKTOP!=='1'||process.env.TRUTINA_PROBE!=='1'||!/^[a-f0-9]{64}$/.test(id))throw Error('Unbound activation');
 const base=resolve(import.meta.dirname,'../..');
 const file=resolve('F:/harness/trutina-launcher/modules',id+'.deflate');
 if(realpathSync.native(file)!==file||lstatSync(file).nlink!==1||lstatSync(file).size>64000000)throw Error('Unsafe module snapshot');
 activate(base,readFileSync(file),pin);
}
