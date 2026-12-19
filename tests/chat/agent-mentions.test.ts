import test from 'node:test';
import assert from 'node:assert/strict';
import {candidates,mentions} from '../../presentation/agent-mentions.ts';
test('local capability search excludes unavailable names and preserves adjacent text and images',()=>{
 const roles=['implement','debug','test-writer','verify','off'].map(name=>({name,source:'built-in',description:'定位',enabled:name!=='off'}));
 const draft='🌳 @subagent:debug，@subagent:implement @1';
 const list=mentions(draft,roles);
 assert.deepEqual(list.map(h=>draft.slice(h.start,h.end)),['@subagent:debug','@subagent:implement']);
 assert.deepEqual(candidates(draft,'定位',roles).map(r=>r.name),['test-writer','verify']);
 assert.equal(candidates(draft+' @subagent:verify','',roles).length,0);
 assert.equal(candidates('','故障',roles)[0].name,'debug');
 assert.equal(mentions('x@subagent:verify',roles).length,0);
});
