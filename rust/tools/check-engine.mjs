import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,mkdirSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {engineRequest,physicalEntries,parallelKeys} from '../../src/chat/native-engine.ts';
import {projections} from '../../src/chat/knowledge-buckets.ts';

const root=mkdtempSync(join(tmpdir(),'vernier-engine-check-'));
mkdirSync(join(root,'目录'));
writeFileSync(join(root,'三.txt'),'not a scan result');
if (process.platform==='win32') symlinkSync(join(root,'目录'),join(root,'link'),'junction');
const health=await engineRequest({op:'health'});
assert.equal(health.protocol,1);
assert.ok(health.workers>=1 && health.workers<=4 && health.pid!==process.pid);
const jobs = Array.from({length:48},(_,i)=>i%2
  ? engineRequest({op:'compact',header:'题',turns:[String(i),'x'],budget:3+String(i).length})
  : physicalEntries(root));
const out=await Promise.all(jobs);
for (const [index,row] of out.entries()){
  if (index%2) assert.equal(row.text,'题'+index);
  else assert.deepEqual(row.map(item=>item.name).sort(),['三.txt','目录']);
}
await assert.rejects(engineRequest({op:'scan',directory:'../'}),/invalid-directory/);
await assert.rejects(engineRequest({op:'exec'}),/unknown-operation/);
await assert.rejects(engineRequest({op:'compact',header:'x'.repeat(2097152)}),/超限/);
if (process.platform==='win32') await assert.rejects(physicalEntries(join(root,'link')),/redirected/);
const input = Float32Array.of(-0.25,0.3,0.4);
const answer=await engineRequest({op:'project',width:3,bits:[...new Uint32Array(input.buffer)]});
assert.deepEqual(answer,[projections(input).flat()]);
const vectors=Array.from({length:97},(_,index)=>Float32Array.from({length:384},(_,col)=>Math.sin(index*8+col)));
assert.deepEqual(await parallelKeys(vectors),vectors.map(vector=>projections(vector).map(entry=>entry[0])));
assert.equal(await parallelKeys(vectors.slice(0,12)),undefined);
await assert.rejects(parallelKeys([...vectors,input]),/shape/);
const executable=fileURLToPath(new URL('../target/release/vernier-engine'+(process.platform==='win32'?'.exe':''),import.meta.url));
const raw=spawnSync(executable,['--stdio'],{windowsHide:true,encoding:'utf8',timeout:5000,
  input:'bad\n{"id":1,"op":"health"}\n{"id":1,"op":"health"}\n'});
assert.equal(raw.status,0);
assert.deepEqual(raw.stdout.trim().split('\n').map(line=>JSON.parse(line).error??'ok').sort(),['json','ok','sequence']);
await new Promise(resolve=>setTimeout(resolve,1400));
const second=await engineRequest({op:'health'});
assert.notEqual(health.pid,second.pid);
console.log(JSON.stringify({protocol:health.protocol,workers:health.workers,parallel:jobs.length,limits:true,restart:true,negative:true}));
