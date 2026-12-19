import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
test('desktop reuses the first authorized bootstrap once, retry never replays it',async()=>{
 const source=readFileSync('workbench/api.js','utf8');
 const window:any={harnessDesktop:{isDesktop:true,sessionKey:()=>'fixture'}};
 let times=0;
 const sandbox={window,document:{currentScript:{defer:true}},location:{hash:''},sessionStorage:{removeItem(){}},Headers,AbortController,URLSearchParams,
  fetch:async()=>{if(++times===1)throw Error('test disconnected');return new Response(JSON.stringify({version:'fresh'}),{headers:{'Content-Type':'application/json'}})}};
 vm.runInNewContext(source,sandbox,{timeout:2000});
 await new Promise(ok=>setTimeout(ok,4));assert.equal(times,1);
 await assert.rejects(window.H.api.bootstrap());
 assert.equal((await window.H.api.bootstrap()).version,'fresh');assert.equal(times,2);
});
