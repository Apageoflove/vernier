/** Verify the process-local probe, strict fast response and Pi's actual PowerShell selection. */
import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { test, type TestContext } from 'node:test';
import { getPowerShellConfig } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/utils/shell.js';
import { childEnv } from '../../src/chat/child-env.ts';
import { powershellInfo } from '../../src/chat/shell-env.ts';

const flags = ['-NoProfile','-NonInteractive','-Version'];
const legacy = '$PSVersionTable.PSVersion.ToString(); $PSVersionTable.PSEdition';

/** Observe the public function in a fresh module without modifying Pi or launching untrusted executables. */
async function probe(t: TestContext, output: string, fail = false) {
  const calls: string[][] = [], limits: number[] = [];
  const original = childProcess.execFile;
  const stub = t.mock.method(childProcess, 'execFile', (...args: Parameters<typeof original>) => {
    const [,argv,options,callback] = args;
    assert.ok(Array.isArray(argv) && typeof callback === 'function' && options && typeof options === 'object');
    assert.equal(options.windowsHide,true);
    assert.ok(options.env && options.env.TEMP);
    calls.push([...argv]);
    limits.push(Number(options.timeout));
    const fast = argv.at(-1) === '-Version';
    queueMicrotask(() => Reflect.apply(callback,undefined,[fast && fail ? Error('unavailable') : null,
      fast ? output : '5.1.22621.0\r\nDesktop\r\n','']));
    return new childProcess.ChildProcess();
  });
  syncBuiltinESMExports();
  try {
    const url = new URL('../../src/chat/shell-env.ts',import.meta.url);
    url.searchParams.set('fresh',String(performance.now()));
    const module: typeof import('../../src/chat/shell-env.ts') = await import(url.href);
    const first = module.powershellInfo();
    assert.equal(first,module.powershellInfo());
    const result = await first;
    assert.equal(first,module.powershellInfo());
    assert.ok(limits.every(value => value > 0 && value <= 20000));
    return {result,calls};
  } finally { stub.mock.restore(); syncBuiltinESMExports(); }
}

test('stable pwsh uses one hidden version query and an identical cached result', async t => {
  if (process.platform !== 'win32') { assert.equal(await powershellInfo(),null); return; }
  const {shell,args} = getPowerShellConfig();
  const {result,calls} = await probe(t,'PowerShell 7.6.9\r\n');
  if (!/^[a-z]:[\\/].*[\\/]pwsh\.exe$/i.test(shell)) {
    assert.deepEqual(calls,[[...args,legacy]]);
    return;
  }
  assert.deepEqual(calls,[flags]);
  assert.deepEqual(result,{label:'PowerShell 7.6.9（Core）',version:'7.6.9',edition:'Core',major:7});
});

test('malformed, oversized, preview, pre-Core and failed fast probes retain the original version-table result', async t => {
  if (process.platform !== 'win32') { assert.equal(await powershellInfo(),null); return; }
  const {shell,args} = getPowerShellConfig();
  for (const text of ['PowerShell 7.4','PowerShell 7.6.0-preview.1','PowerShell 5.1.0','PowerShell 07.1.0',
    'PowerShell 7.3.2\nextra',' PowerShell 7.3.2','PowerShell 7.3.2\n\n','PowerShell ' + '7'.repeat(300) + '.1.0','']) {
    const {calls,result} = await probe(t,text,!text);
    const expected = [[...args,legacy]];
    if (/^[a-z]:[\\/].*[\\/]pwsh\.exe$/i.test(shell)) expected.unshift(flags);
    assert.deepEqual(calls,expected);
    assert.deepEqual(result,{label:'Windows PowerShell 5.1.22621.0（Desktop）',version:'5.1.22621.0',edition:'Desktop',major:5});
  }
});

test('real Pi version, edition and cache match the original PowerShell command', async t => {
  if (process.platform !== 'win32') { assert.equal(await powershellInfo(),null); return; }
  const {shell,args} = getPowerShellConfig();
  const start = performance.now();
  const current = await powershellInfo();
  const fast = performance.now() - start;
  assert.ok(current);
  const then = performance.now();
  const original = execFileSync(shell,[...args,legacy],{env:childEnv(process.env),windowsHide:true,encoding:'utf8',timeout:20000});
  assert.deepEqual([current.version,current.edition],original.trim().split(/\r?\n/));
  assert.equal(await powershellInfo(),current);
  t.diagnostic(current.label + ' probe=' + Math.round(fast) + 'ms version-table=' + Math.round(performance.now()-then) + 'ms');
});
