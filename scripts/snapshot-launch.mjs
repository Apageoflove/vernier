// Build an explicit, content-addressed Windows desktop snapshot. No code runs at import or on tree changes.
import {readFileSync, writeFileSync, existsSync, mkdtempSync, realpathSync, lstatSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';

const root='F:/harness/trutina-launcher';
const digest=b=>createHash('sha256').update(b).digest('hex');
const hex=s=>typeof s==='string'&&/^[0-9a-f]{64}$/.test(s);
const paths={shell:'resources/app.asar',backend:'resources/backend/harness/src/chat/engine.ts',renderer:'resources/backend/harness/workbench/index.html'};
/** Reject both case aliases and file/directory conflicts, even when building on a case-sensitive filesystem. */
export function inventory(manifest,id){
 assert.ok(hex(id)&&id===manifest.buildId&&hex(manifest.trustId));
 const found=new Map(),dirs=new Set(),leaves=new Set();
 const result=manifest.files.map(({name,size,hash})=>{
   assert.ok(Number.isSafeInteger(size)&&size>=0&&hex(hash)&&typeof name==='string');
   const lower=name.toLowerCase();
   assert.ok(!leaves.has(lower)&&!dirs.has(lower));
   const parts=lower.split('/');
   for(let k=0;k<parts.length;k++){
     assert.ok(parts[k]&&!/[<>:"\\|?*\x00-\x1f]|[ .]$|^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(parts[k]));
     if(k){const parent=parts.slice(0,k).join('/');assert.ok(!leaves.has(parent));dirs.add(parent)}
   }
   found.set(name,hash);leaves.add(lower);
   return [hash,size,name].join('\t')+'\n';
 }).join('');
 assert.ok(found.has('trutina.exe'));
 for(const [key,file] of Object.entries(paths))assert.ok(hex(manifest.components[key])&&found.get(file)===manifest.components[key]);
 return result;
}
/** Generate the same canonical receipt as the Electron shell. */
export function receipt(manifest,nonce){
 assert.match(nonce,/^[a-f0-9]{32}$/);
 const {shell,backend,renderer}=manifest.components;
 return JSON.stringify({buildId:manifest.buildId,nonce,shell,backend,renderer});
}
/** Adapt only the pinned verifier's input and handle ownership, keeping its validation algorithm intact. */
export function compileSources(){
 const original=readFileSync(new URL('verified-package.cs',import.meta.url));
 assert.equal(digest(original),'ba9affbe10c1ba5d42c4e1f3d87693ffd327d8330a054e3bdb2b0aab8f92b757');
 let code=original.toString();
 for(const [before,after] of [
   ['unsafe class VerifiedPackage','unsafe partial class VerifiedPackage'],
   ['void Load(Node root)','void Load(Node root, Stream input)'],
   ['new StreamReader(Console.OpenStandardInput(),','new StreamReader(input,'],
   ['Load(Root(args[0]));','Load(Root(args[0]),Console.OpenStandardInput());'],
   ['<files.Count) {','<batch.Count) {'],
   ['var n=files[index];','var n=batch[index];'],
   ['try { Parallel.For(0,options.MaxDegreeOfParallelism,options,Worker); }','try { ScanInOrder(); }'],
   ['} finally { CloseHandle(h); }','} finally { n.Handle=h; }']
 ]){
   assert.equal(code.split(before).length,2,before);
   code=code.replace(before,after);
 }
 return code;
}
/** Reject redirected or multiply-linked sources before sealing any executable inputs. */
function pinned(file,expected){
 const path=resolve(file),s=lstatSync(path);
 assert.ok(s.isFile()&&s.nlink===1&&realpathSync.native(path)===path);
 const b=readFileSync(path);assert.equal(digest(b),expected);return b;
}
/** Compile into a fresh E: scratch folder. Publication and shortcut switching are separate operations. */
export function compile(id,expected,moduleDigest){
 assert.ok(hex(id)&&hex(expected)&&process.platform==='win32');
 const manifest=JSON.parse(pinned(join(root,'manifests',id+'.json'),expected));
 const inv=inventory(manifest,id);
 assert.ok(hex(moduleDigest));
 pinned(join(root,'modules',id+'.deflate'),moduleDigest);
 const raw=pinned(join(root,'launch.cmd'),'3a2ef111b037099c0106a82053a9129e2039216cc4c52774c8a0a05737df8f48').toString();
 const env=Array.from(raw.matchAll(/^set "([A-Za-z0-9_]+)=([^"\r\n]+)"\r?$/gm),m=>m[1]+'='+m[2]).join('\n');
 assert.ok(env.includes('HARNESS_PROTECT_SYSTEM_DRIVE=1')&&env.includes('TEMP=E:\\agent\\codex\\tmp\\trutina-desktop\\temp'));
 const dir=mkdtempSync('E:/agent/codex/tmp/trutina-e163/pin-');
 const save=(file,src)=>writeFileSync(join(dir,file),src,{flag:'wx'});
 save('native.cs',compileSources());save('inventory',inv);save('env',env);
 // Enable overlap only for a shell whose reviewed entry implements the preimage barrier.
 const shell=pinned(join(root,'generations',id,paths.shell),manifest.components.shell);
 const overlap=shell.includes('TRUTINA_SCAN_SEAL')&&shell.includes('await releaseInventory(); backend.admitted = true;');
 save('seal',[id,expected,receipt(manifest,'0'.repeat(32)),moduleDigest,overlap?'barrier':'serial'].join('\n'));
 const settings=JSON.parse(readFileSync(join(root,'routing.json'),'utf8'));
 assert.ok(settings.version===1&&Object.keys(settings).length===2&&Array.isArray(settings.order)&&settings.order.length>=2&&settings.order.length<=12&&new Set(settings.order).size===settings.order.length&&settings.order.every(id=>/^[a-z0-9][\w.-]{0,79}\/[\w.:-]{1,119}$/i.test(id)));
 save('policy',JSON.stringify(settings));
 const src=fileURLToPath(new URL('snapshot-launcher.cs',import.meta.url));
 const template=fileURLToPath(new URL('silent-launcher.cs',import.meta.url));
 const skin=join(dir,'startup.cs');
 const windowSource=pinned(template,'356a88bbda984d0fe3b9da09b4e7f87da216933cd7d0aa1dd8e8c60ec4495eb9');
 save('startup.cs',windowSource.toString().replace('    string status;', '    string status="正在校验已安装构建";'));
 const out=join(dir,'Trutina-Snapshot.exe');
 const r=spawnSync('C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe',['/nologo','/codepage:65001','/unsafe','/optimize+','/target:winexe','/main:SnapshotLauncher','/r:System.Drawing.dll','/r:System.Web.Extensions.dll','/r:System.Windows.Forms.dll','/r:System.IO.Compression.dll','/r:System.IO.Compression.FileSystem.dll','/out:'+out,...['inventory','env','seal','policy'].map(n=>'/resource:'+n+','+n),'native.cs',skin,src],{cwd:dir,windowsHide:true,timeout:20000,encoding:'utf8'});
 if(r.status!==0)throw Error(r.stdout+r.stderr);
 return {id,expected,overlap,files:manifest.files.length,dir,out,exeHash:digest(readFileSync(out))};
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url) console.log(JSON.stringify(compile(process.argv[2],process.argv[3],process.argv[4])));
