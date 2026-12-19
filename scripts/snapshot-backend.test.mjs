// Gate the accelerated loader on an attested desktop, never just a caller's environment.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {BackendManager} from '../desktop/backend.js';
const seal='c'.repeat(64);
test('immutable module preloader requires a valid receipt handshake and identity',()=>{
 const o={platform:'win32',appRoot:'F:/fixture',dataRoot:'E:/data',cliPath:'F:/fixture/src/cli.ts',env:{TRUTINA_MODULE_SEAL:seal,TRUTINA_BUILD_ID:seal},attest:()=>true};
 const backend=new BackendManager(o); backend.attest=o.attest;
 assert.deepEqual(backend.args().slice(1,4),['--import',new URL('snapshot-modules.mjs','file:///F:/fixture/src/').href,o.cliPath]);
 assert.equal(backend.env().TRUTINA_MODULE_SEAL,seal);
 for(const t of [{attest:undefined},{platform:'linux'},{appRoot:''},{env:{...o.env,TRUTINA_MODULE_SEAL:'x'}},{env:{...o.env,TRUTINA_BUILD_ID:''}}]){
    const ordinary=new BackendManager({...o,...t}); ordinary.attest={...o,...t}.attest;
    assert.equal(ordinary.args()[1],o.cliPath);
    assert.equal(ordinary.env().TRUTINA_MODULE_SEAL,undefined);
 }
});
