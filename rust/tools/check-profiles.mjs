import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const probe = "import { kernelFor } from './src/chat/native-kernel.ts'; console.log(['shell','alignment','index','context','scan','cost','budget','routing'].filter(name=>kernelFor(name)).join(','))";
for (const [names, expect] of [
  [[], ''], [['fast'], 'shell,alignment,index,context,scan'], [['shell'], 'shell'],
  [['cost','budget'], 'cost,budget'], [['alignment','routing'], 'alignment,routing'],
  [['all'], 'shell,alignment,index,context,scan,cost,budget,routing'],
  [['typo'], null],
]) {
  const flags = names.map(name => '--conditions=vernier-rust' + (name === 'all' ? '' : '-' + name));
  const run = spawnSync(process.execPath, [...flags, '--input-type=module','-e',probe],
    {cwd:root, encoding:'utf8',timeout:5000, windowsHide:true});
  if (expect === null) {
    assert.equal(run.status,1);
    assert.match(run.stderr,/未知的 Rust/);
  } else {
    assert.equal(run.status,0,run.stderr);
    assert.equal(run.stdout.trim(),expect);
  }
}
console.log('profiles OK',7);
