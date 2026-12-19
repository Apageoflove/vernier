import {test} from 'node:test';
import assert from 'node:assert/strict';
import {sourceLens} from '../../src/chat/source-lens.ts';
test('AST distinguishes nested methods, comments, multiline declarations and scalar type mismatch',()=>{
 const code='/*\nexport function notReal(){}\n*/\nexport class Counter {\n  next(n:number){return n+1}\n}\nconst\n total:number = "42";';
 const out=sourceLens('a.ts',code,10,true);
 assert.match(out,/Counter@13/);assert.match(out,/Counter.next@14/);assert.match(out,/total@17/);
 assert.match(out,/类型不匹配/);assert.doesNotMatch(out,/notReal/);
 assert.match(sourceLens('a.js','const x: string=3',1,true),/语法检查未通过/);
 assert.doesNotMatch(sourceLens('a.ts','const n: string = "s";',1,true),/不匹配/);
 assert.equal(sourceLens('a.js',' '.repeat(192*1024+1),1,true),'');
});
