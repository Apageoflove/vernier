/** Competing languages need distinct evidence margins. Weak or same-language hits cannot get a rescue. */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import { translationEvidence } from '../../src/chat/knowledge-retrieval.ts';

test('only independently aligned, cross-script near misses qualify and no exact identifier gets a boost',()=>{
  const query='数据库应该如何恢复？', english='Restore the database from the most recent verified snapshot.';
  assert.ok(translationEvidence(query,english,0.37,0.81,0.835,0.24)>0);
  assert.equal(translationEvidence(query,english,0.225,0.81,0.835,0.24),0);
  assert.equal(translationEvidence(query,english,0.45,0.72,0.835,0.24),0);
  assert.equal(translationEvidence(query,'这里有不同主题的操作手册',0.34,0.82,0.835,0.24),0);
  assert.equal(translationEvidence('ERR1125 出错怎么办',english,0.36,0.84,0.835,0.24),0);
});
