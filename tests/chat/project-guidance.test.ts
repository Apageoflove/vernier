/** Check that a project never acquires a grant by visiting a conversation. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pathKey } from '../../src/platform.ts';
import { projectGuidance, approvedPrefixes } from '../../src/chat/project-guidance.ts';

test('only an active exact local approval can be promoted and revoked in this project', () => {
  const state = new Map<string,unknown>();
  const store = { getState: <T>(key:string) => (state.get(key) as T) ?? null,
    setState: (key:string,value:unknown) => {state.set(key,value);} };
  const a = {id:'a', project:process.cwd(), origin:'user'};
  const b = {...a,id:'b'};
  const other = {...b,project:a.project+'/other'};
  const grant = {command:'git status --short',prefix:'git status',project:pathKey(a.project),tool:'powershell'};
  state.set('chat:scoped-grants:a',[grant,{...grant,command:null},{...grant,command:'send',project:pathKey(other.project)}]);
  const view = projectGuidance(store,a);
  assert.equal(view.learning,true);
  assert.equal(view.routing,'shadow');
  projectGuidance(store,a,{action:'routing',mode:'auto'});
  assert.equal(projectGuidance(store,b).routing,'auto');
  assert.equal(projectGuidance(store,other).routing,'shadow');
  projectGuidance(store,b,{action:'routing',mode:'off'});
  assert.equal(projectGuidance(store,a).routing,'off');
  assert.equal(view.candidates.length,1);
  assert.deepEqual(projectGuidance(store,b).grants,[]);
  const id = view.candidates[0]!.id;
  assert.throws(()=>projectGuidance(store,b,{action:'remember',id}));
  assert.throws(()=>projectGuidance(store,{...a,origin:'bot:test'},{action:'remember',id}));
  projectGuidance(store,a,{action:'remember',id});
  assert.equal(projectGuidance(store,b).grants.length,1);
  assert.deepEqual(projectGuidance(store,other).grants,[]);
  for (const [tool,cmd,origin,expected] of [
    ['powershell',grant.command,'user',1], ['bash',grant.command,'user',0],
    ['powershell',grant.command+' .','user',0], ['powershell',grant.command,'bot:test',0],
  ] as const) assert.equal(approvedPrefixes(store,a.project,origin,tool,cmd).length,expected);
  projectGuidance(store,a,{action:'learning',enabled:false});
  assert.equal(projectGuidance(store,b).learning,false);
  assert.equal(projectGuidance(store,other).learning,true);
  projectGuidance(store,b,{action:'revoke',id});
  assert.deepEqual(projectGuidance(store,a).grants,[]);
});
