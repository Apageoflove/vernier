// Exercise the shipped entry and its fallback without loading the desktop or a remote service.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

/** Read only the checked-in local UI artifacts. */
function asset(file:string){ return readFileSync(new URL('../../workbench/'+file,import.meta.url),'utf8'); }
test('compiled client is local, CSP compatible and installed before the only boot',()=>{
  const html=asset('index.html');
  assert.match(html,/<link rel="stylesheet" href="\/presentation.css">/);
  assert.match(html,/<script src="\/presentation.js" defer><\/script>[\s\S]*<script src="\/app.js" defer>/);
  const client=asset('presentation.js');
  assert.ok(!/\beval\(|\bnew Function\(|new EventSource\(|\bfetch\(/.test(client));
  new vm.Script(client);
  assert.ok(asset('app.js').includes('H.presentation?.activate'));
  assert.ok(asset('presentation.css').includes('data-presentation'));
});
test('legacy opt-out needs neither DOM setup nor any network requests',()=>{
  const H:Record<string,unknown>={};
  const context = {window:{H},location:{search:'?view=legacy'},URLSearchParams,console};
  vm.runInNewContext(asset('presentation.js'),context);
  assert.equal(H.presentation,undefined);
});
