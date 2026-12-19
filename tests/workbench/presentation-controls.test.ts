// Guard the presentation adapter and test the existing ordered-image document in isolation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as editor from '../../presentation/composer-document.ts';
/** Load a local file, with no network or host session. */
function read(name:string){return readFileSync(new URL('../../'+name,import.meta.url),'utf8');}
test('toolbar keeps one command owner and four permission radios with separate management',()=>{
  const controls=read('presentation/ComposerToolbar.svelte');
  assert.ok(controls.includes('fitActions('));
  assert.ok(controls.includes('aria-describedby'));
  assert.ok(controls.includes('220'));
  assert.ok(!read('presentation/main.ts').includes('patchCurrent('));
  assert.equal(controls.match(/patchCurrent\(\{permission:mode\.value\}\)/g)?.length,1);
  assert.equal(controls.match(/\{value:'(?:ask|auto-edit|full|all)',title:/g)?.length,4);
  for(const action of ['project-guidance','revoke-session-grants'])assert.ok(read('presentation/SettingsBasics.svelte').includes(action));
  assert.doesNotMatch(read('presentation/main.ts'),/sessionAccess|resourceEditor|toolbar,/);
  const html=read('workbench/index.html');
  for(const old of ['composer','attachments','settings-core','render','session-memory','knowledge-attachment','plugins']){
    assert.ok(!html.includes('src="/'+old+'.js"'));
  }
  assert.doesNotMatch(read('presentation/composer-main.ts'),/orderedComposer|thinkLadder/);
  assert.doesNotMatch(read('workbench/app.js'),/\bh\(['"](?:form|label|textarea|select|button|article)['"]/);
});
test('ordered attachments keep emoji boundaries, @ and identical offsets',()=>{
  const text='😀@原文';
  assert.notEqual(editor.offset(text,1),1);
  const ordered=editor.sort(text,[{id:'before',textOffset:2},{id:'after',textOffset:2}]);
  assert.equal(ordered.map((item:any)=>item.id).join(','),'before,after');
  assert.equal(editor.runs(text,ordered).filter((part:any)=>typeof part==='string').join(''),text);
});
