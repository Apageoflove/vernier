// Verify concurrent UI events against the public settings controller and real Svelte forms.
import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {settingsView} from './next-retrieve-fixture.mjs';
import type {Patch,Preferences} from '../../presentation/settings-state.ts';

/** Keep the first mutation in flight while more controls are edited. */
async function agents(t:TestContext){
  const hold=Promise.withResolvers<void>();
  const requests:Array<{patch:Preferences;base:Preferences}>=[];
  let active=0,peak=0;
  const initial={subagents:{models:{saved:'one'},agents:{saved:false},maxParallel:3,verifyGate:true}};
  let server:Preferences=structuredClone(initial);
  const ui=await settingsView(t,null,{settings:initial},{
    settings:async (patch:Preferences,base:Patch)=>{
      active++;peak=Math.max(peak,active);
      requests.push(structuredClone({patch,base}));
      try{
        if(requests.length===1)await hold.promise;
        // The compiled form and the Node transport have separate JavaScript realms.
        assert.deepEqual(structuredClone(base.subagents),structuredClone(server.subagents));
        server={...server,subagents:{...server.subagents,...patch.subagents}};
        return structuredClone(server);
      }finally{active--;}
    },
  });
  ui.state.models=['one','two'].map(id=>({id,label:id,providerId:'catalog'}));
  ui.state.agents=['alpha','beta'].map(name=>({name,enabledByDefault:true,source:'built-in'}));
  ui.H.settings.open('agents');
  await ui.tick();
  const models=[...ui.d.querySelectorAll<HTMLSelectElement>('.agent-row select')];
  const choose=(idx:number,id:string)=>ui.enter(models[idx],id,'change');
  return {...ui,hold,requests,models,choose,peak:()=>peak};
}

test('successive selections and different controls serialize against acknowledged maps',async t=>{
  const {hold,requests,peak,choose,models,find,tick,enter,state,notes}=await agents(t);
  choose(0,'one');choose(0,'two');
  await tick();
  assert.equal(models[0].disabled,false);
  assert.equal(models[0].value,'two');
  choose(1,'one');
  const input=(selector:string)=>{
    const el=find<HTMLInputElement>(selector);
    assert.ok(el,selector);
    return el;
  };
  input('[aria-label="启用 alpha"]').click();
  input('[aria-label="启用 beta"]').click();
  enter(input('#settings-agent-limit'),'7','change');
  input('[aria-label="完成前强制验证"]').click();
  await tick();
  assert.equal(requests.length,1);
  hold.resolve();await tick();
  assert.equal(peak(),1);
  assert.deepEqual(notes,[]);
  assert.deepEqual(requests.map(r=>r.patch.subagents),[
    {models:{saved:'one',alpha:'one'}},{models:{saved:'one',alpha:'two'}},
    {models:{saved:'one',alpha:'two',beta:'one'}},{agents:{saved:false,alpha:false}},
    {agents:{saved:false,alpha:false,beta:false}},{maxParallel:7},{verifyGate:false},
  ]);
  assert.deepEqual(state.settings.subagents,{models:{saved:'one',alpha:'two',beta:'one'},
    agents:{saved:false,alpha:false,beta:false},maxParallel:7,verifyGate:false});
});

test('a refused override does not leak into the next role update',async t=>{
  const {hold,choose,tick,requests,models,notes}=await agents(t);
  choose(0,'one');choose(1,'two');await tick();
  hold.reject(Error('暂时失败'));await tick();
  assert.equal(requests.length,2);
  assert.deepEqual(requests[1].patch,{subagents:{models:{saved:'one',beta:'two'}}});
  assert.equal(models[0].value,'');
  assert.equal(models[1].value,'two');
  assert.deepEqual(notes,['暂时失败']);
});

test('a concurrent settings conflict retains every local choice through SSE without replaying a stale base',async t=>{
  const {hold,choose,models,tick,requests,H,state,find}=await agents(t);
  choose(0,'one');choose(1,'two');await tick();
  state.settings={subagents:{models:{external:'one'}}};
  H.settings.onEvent({type:'settings'});
  hold.reject(Object.assign(Error('编辑冲突'),{status:409}));
  await tick();
  H.settings.onEvent({type:'settings'});
  await tick();
  assert.equal(requests.length,1);
  assert.deepEqual(state.settings.subagents?.models,{external:'one'});
  const alert=find('[data-dirty=true] [role=alert]');
  assert.ok(alert);
  assert.match(alert.textContent,/冲突.*保留/);
  assert.equal(H.settings.isOpen(),true);
  assert.deepEqual(models.map(m=>m.value),['one','two']);
  const list=find('.override-list');
  assert.ok(list);
  assert.deepEqual([...list.querySelectorAll('select')].map(m=>m.value),['one','two']);
  H.settings.close();
  assert.equal(H.settings.isOpen(),true);
});

test('classic and enhanced session commands follow live disabled states and only fire after settings closes',async t=>{
  for(const enhanced of [false,true]){
    const {H,w,d,button,tick}=await settingsView(t,null);
    if(!enhanced)delete d.documentElement.dataset.presentation;
    delete H.presentation;
    const clicks:string[]=[];
    const ids=['project-guidance','revoke-session-grants'];
    const originals=ids.map((id,i)=>{
      const b=d.createElement('button');b.id=id;b.textContent=i?'撤销本会话授权':'本项目的授权与学习偏好';
      b.addEventListener('click',()=>clicks.push(id+':'+String(H.settings.isOpen())));
      d.body.append(b);return b;
    });
    for(const original of originals){
      original.disabled=true;
      H.settings.open('permissions');await tick();
      const dialog=d.querySelector('dialog.settings');
      assert.ok(dialog);
      const link=button(original.textContent,dialog);
      assert.ok(link,original.textContent);
      assert.equal(link.disabled,true);link.click();assert.equal(H.settings.isOpen(),true);
      original.disabled=false;await tick();assert.equal(link.disabled,false);
      link.click();await tick();assert.equal(H.settings.isOpen(),false);
    }
    assert.deepEqual(clicks,ids.map(id=>id+':false'));
    assert.equal(w.document.querySelectorAll('dialog.settings[open]').length,0);
  }
});
