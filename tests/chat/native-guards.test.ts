import {test} from 'node:test';
import assert from 'node:assert/strict';
import {changedHazards} from '../../src/chat/source-lens.ts';
test('AST guards compare code with its baseline and ignore prose',()=>{
 const a='try{f()}catch(e){}';
 assert.deepEqual(changedHazards('a.ts',a,'\n'+a),[]);
 assert.deepEqual(changedHazards('a.ts','',JSON.stringify(a)),[]);
 assert.deepEqual(changedHazards('a.ts','','try{f()}catch(e){/* optional */}'),[]);
 assert.deepEqual(changedHazards('a.ts','',a),['空 catch@1']);
 assert.deepEqual(changedHazards('a.ts','','function f(){try{g()}finally{return 3}}'),['finally 返回覆盖异常@1']);
 assert.deepEqual(changedHazards('a.ts','','test.only(1)'),[]);
 assert.deepEqual(changedHazards('a.test.ts','','test.only(1)'),['聚焦或跳过测试@1']);
});