import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
test('workbench, desktop and installation lock agree on the product version',()=>{
 const pkg=(name:string)=>JSON.parse(readFileSync(new URL('../../'+name,import.meta.url),'utf8'));
 const version=pkg('package.json').version,lock=pkg('desktop/package-lock.json');
 assert.match(version,/^\d+\.\d+\.\d+$/);
 assert.equal(pkg('desktop/package.json').version,version);
 assert.equal(lock.version,version);
 assert.equal(lock.packages[''].version,version);
});
