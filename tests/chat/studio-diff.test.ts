import {test} from 'node:test';
import assert from 'node:assert/strict';
import {files,diffPairs} from '../../presentation/graph-view.ts';
test('pair only data rows, preserve headers, context and unmatched lines',()=>{
 const patch='diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,1 +1,2 @@\n-a\n+b\n+c\n inline\n\\ No newline at end of file\ndiff --git a/b b/b\n--- a/b\n+++ /dev/null\n@@ -1 +0 @@\n-z';
 const [a,b]=files(patch);
 const r=diffPairs(a.text);
 assert.equal(r.added,2);assert.equal(r.removed,1);assert.equal(r.out[4].after,'+b');
 assert.equal(r.out[5].before,'');assert.equal(r.out[7].context,true);
 assert.equal(b.name,'b');assert.equal(diffPairs(b.text).removed,1);
});
