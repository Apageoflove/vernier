// Offline packing and reproducible cold-import benchmark, run with this generation's Electron in Node mode.
import {registerHooks,stripTypeScriptTypes} from 'node:module';
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync,realpathSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {deflateRawSync} from 'node:zlib';
import assert from 'node:assert/strict';
import {scoped,activate,validateArchive} from '../src/snapshot-modules.mjs';
const [mode,id,seal,output]=process.argv.slice(2);
const sha=b=>createHash('sha256').update(b).digest('hex');
assert.equal(process.env.HARNESS_TRUTINA_OFFLINE,'1');
assert.ok(['pack','plain','fast'].includes(mode)&&/^[a-f0-9]{64}$/.test(id));
const root=resolve('F:/harness/trutina-launcher'),base=resolve(root,'generations',id,'resources/backend');
const raw=readFileSync(resolve(root,'manifests',id+'.json'));
assert.equal(sha(raw),seal);
const manifest=JSON.parse(raw);
assert.equal(id,manifest.buildId);
const pins=new Map(manifest.files.map(f=>[f.name,f.hash]));
const prefix=pathToFileURL(base).href+'/';
const paths=new Map(),edges=[],started=performance.now();
const local=url=>url?.startsWith(prefix)?url.slice(prefix.length):'';
if(mode==='pack')registerHooks({
 resolve(s,c,next){
   const r=next(s,c),p=local(c.parentURL),name=local(r.url);
   if(scoped(p)&&scoped(name)&&!s.includes(':')&&c.conditions.includes('import')&&!c.conditions.includes('require'))edges.push([p,s,name]);
   return r;
 },
 load(url,c,next){
   const r=next(url,c),name=local(url);
   if(scoped(name)&&['module','module-typescript'].includes(r.format)){
     const disk=resolve(base,name);
     assert.equal(realpathSync.native(disk),disk);
     const bytes=readFileSync(disk);
     assert.equal(sha(bytes),pins.get('resources/backend/'+name),name);
     const source=bytes.toString('utf8');
     paths.set(name,r.format==='module-typescript'?stripTypeScriptTypes(source,{mode:'strip'}):source);
   }
   return r;
 }
});
if(mode==='fast'){
 const bytes=readFileSync(output);
 activate(base,bytes,process.argv[6]);
}
const activated=performance.now();
for(const file of ['cli.ts','workbench/server.ts','chat/index.ts']) {
 await import(prefix+'harness/src/'+file);
 console.log(file,Math.round(performance.now()-started));
}
if(mode==='pack'){
 const graph={format:1,node:process.versions.node,files:[...paths].sort(([a],[b])=>a<b?-1:1),
   routes:edges.filter(([from,,to])=>paths.has(from)&&paths.has(to)).sort()};
 validateArchive(graph);
 const buf=deflateRawSync(Buffer.from(JSON.stringify(graph)),{level:2});
 writeFileSync(output,buf,{flag:'wx'});
 console.log(JSON.stringify({files:paths.size,edges:graph.routes.length,bytes:buf.length,digest:sha(buf)}));
}else console.log(JSON.stringify({mode,load:activated-started,total:performance.now()-started}));
