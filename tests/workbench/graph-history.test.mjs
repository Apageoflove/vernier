import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {workbench} from './alignment-ui-fixture.mjs';

const common={conversationId:'alpha',status:'done',startedAt:'2026-12-20T10:00:00Z',endedAt:'2026-12-20T10:00:04Z',attachments:[],blocks:[]};
const assessment={blocked:2,reasons:['等待输入数据','缺少复核回执'],delivered:true,verification:'unverified'};
test('graph review stays on a visible conversation turn across new events and excludes live jobs',async t=>{
  const turns=[
    {...common,id:'old',userText:'历史检查',assessment,blocks:[
      {kind:'tool',name:'read',id:'x',args:{path:'example.txt'},status:'done',result:'历史回执'}]},
    {...common,id:'hidden',hidden:true,userText:'其他分支'},
    {...common,id:'second',userText:'普通问答',assessment:{...assessment,blocked:0,reasons:[]}}
  ];
  const {page,requests,emit}=await workbench(t,{turns,respond:({path})=>{
    if(path.endsWith('/supervisor/graph'))return null;
    if(path.endsWith('/background-jobs'))return [{id:'active',status:'running',command:'live-only'}];
    if(path.includes('/supervisor/'))return {revision:0,paths:[]};
  }});
  const canvas=page.locator('.graph-switch [data-view=canvas]');
  const picker=page.getByLabel('回看轮次');
  await canvas.click();
  await picker.waitFor();
  assert.equal(await picker.locator('option').count(),3);
  await page.locator('.run-tools').getByText('已回答 · 未独立核验').waitFor();
  await picker.selectOption('old');
  await page.locator('.graph-history summary').click();
  await page.getByText('缺少复核回执',{exact:true}).waitFor();
  assert.equal(await page.locator('.run-tools button').count(),1);
  await page.locator('.live-box').click();
  await page.locator('.live-inspect').getByText('历史回执').waitFor();
  if(process.env.VERNIER_CAPTURE)await page.locator('.studio').screenshot({path:join(process.env.VERNIER_CAPTURE,'graph-history.png')});
  emit({seq:1,type:'turn',turn:{...common,id:'new',userText:'新轮次'}});
  await page.getByText('有新进展',{exact:true}).waitFor();
  assert.equal(await picker.inputValue(),'old');
  assert.match(await page.locator('.live-root').innerText(),/历史检查/);
  assert.equal(await page.locator('.live-box').count(),1);
  await page.getByText('返回实时',{exact:true}).click();
  await page.locator('.live-root').getByText('新轮次').waitFor();
  await page.evaluate(()=>{H.current().archived=true;});
  await page.locator('.run-tools').getByText('重新执行').waitFor({state:'hidden'});
  await picker.selectOption('old');
  await page.evaluate(()=>H.state.turns.find(t=>t.id==='old').hidden=true);
  await page.getByText('所选轮次已移出当前分支。').waitFor();
  await page.evaluate(()=>H.actions.open('beta'));
  await canvas.click();
  await page.getByText('此会话还没有运行记录。').waitFor();
  assert.equal(await picker.locator('option').count(),1);
  assert.ok(!requests.some(r=>r.method==='POST'&&/\/(send|continue|abort|supervisor\/graph)$/.test(r.path)));
});

test('revisits isolate a matching tool, minimize restores chat, and motion pauses when browsing',async t=>{
 const calls=Array.from({length:30},(_,index)=>({kind:'tool',name:index===13?'read':['grep','ls','find','observation_read','read'][index%5],status:'done',id:'read'+index,args:{path:'src/'+index+'.ts'},result:'记录 '+index}));
 const turns=[{...common,id:'first',userText:'核查模块',blocks:[{kind:'subagent',id:'sub',status:'done',description:'查阅代码',childTurns:calls}]},
   {...common,id:'later',userText:'修改模块',blocks:[{kind:'tool',name:'edit',status:'done',id:'edit',args:{path:'src/13.ts'}}]}];
 const {page,emit}=await workbench(t,{turns,respond:({path})=>{
   if(path.endsWith('/supervisor/graph'))return null;
   if(path.endsWith('/background-jobs'))return [];
   if(path.includes('/supervisor/'))return {revision:0,paths:[]};
 }});
 await page.locator('.graph-switch [data-view=canvas]').click();
 await page.locator('.trace-links button').click();
 const folded=page.locator('.live-box.fold');
 await folded.waitFor();
 assert.equal(await folded.evaluate(el=>el.scrollWidth<=el.clientWidth+1&&[...el.children].every(c=>c.getBoundingClientRect().right<=el.getBoundingClientRect().right+1)),true);
 assert.match(await folded.getAttribute('title'),/observation_read/);
 assert.equal(await page.locator('.live-box').count(),3);
 assert.match(await page.locator('.live-box.revisited').innerText(),/src\/13.ts/);
 await folded.click();
 assert.equal(await page.locator('.live-box').count(),32);
 await folded.click();
 await page.getByLabel('最小化任务图').click();
 assert.ok(await page.isVisible('#input'));
 assert.equal(await page.locator('#input').evaluate(el=>!!el.closest('[inert]')),false);
 assert.ok((await page.locator('.studio').boundingBox()).height<=42);
 await page.getByLabel('还原任务图').click();
 assert.equal(await page.getByLabel('回看轮次').inputValue(),'first');
 await page.getByText('返回实时',{exact:true}).click();
 const more=[...calls.map(c=>({...c,status:'failed'})),{...calls[0],name:'read',id:'newcall',status:'running',args:{path:'focus.ts'}}];
 emit({seq:1,type:'turn',turn:{...common,id:'current',status:'running',endedAt:null,userText:'代码检查',blocks:more}});
 const focus=page.locator('.live-box[title="focus.ts"]');
 await focus.waitFor();
 await page.waitForFunction(()=>document.querySelector('.live-scroll').scrollTop>1000);
 const view=await page.locator('.live-scroll').boundingBox(),node=await focus.boundingBox();
 assert.ok(node.y>view.y&&node.y+node.height<view.y+view.height);
 await page.locator('.live-scroll').dispatchEvent('wheel',{deltaY:-140});
 await page.getByText('跟随进度',{exact:true}).click();
 assert.equal(await page.locator('.trace-stop').count(),3);
 await page.locator('.graph-switch [data-view=split]').click();
 await page.setViewportSize({width:885,height:770});
 await page.getByLabel('还原任务图').waitFor({timeout:2800});
 assert.ok(await page.isVisible('#input'));
});

test('project history can inspect a merged branch without dispatching from it',async t=>{
 const turns=[{...common,id:'mainNow',userText:'复核主线',blocks:[{kind:'tool',name:'edit',id:'edit',args:{path:'src/a.ts'},status:'done'}]}];
 const branch={id:'branch',project:'E:/branch',origin:'user'};
 const {page,requests}=await workbench(t,{turns,respond:({path})=>{
   if(path.endsWith('/project-history'))return {scope:{},next:0,turns:[{id:'merged',conversationId:'branch',title:'工作树改动',project:branch.project,
     startedAt:'2026-12-19T10:00:00Z',branch:'feature',state:'merged',status:'done',files:['src/a.ts'],count:1}]};
   if(path.endsWith('/conversations/branch'))return {conversation:branch,turns:[{...common,conversationId:'branch',id:'merged',userText:'工作树改动',blocks:[{kind:'tool',name:'edit',status:'done',id:'branch:id',args:{path:'src/a.ts'}}]}]};
   if(path.endsWith('/supervisor/graph'))return null;
   if(path.endsWith('/background-jobs'))return [];
   if(path.includes('/supervisor/'))return {revision:0,paths:[]};
 }});
 await page.locator('.graph-switch [data-view=canvas]').click();
 await page.locator('.project-scope').click();
 await page.locator('.trace-stop').getByText(/已合并/).waitFor();
 await page.locator('.trace-links button').click();
 await page.locator('.live-root').getByText('工作树改动').waitFor();
 assert.equal(await page.locator('.run-tools button').count(),1);
 assert.equal(await page.evaluate(()=>H.state.currentId),'alpha');
 await page.getByText('返回实时',{exact:true}).click();
 await page.locator('.live-root').getByText('复核主线').waitFor();
 assert.ok(!requests.some(r=>r.method==='POST'&&r.path.includes('/conversations/branch')));
});

test('new prompts append on the same canvas; older branches can expand alongside the current calls',async t=>{
 const turn=(id,tool)=>({...common,id,userText:id,blocks:[{kind:'tool',name:tool,status:'done',id:'same',args:{path:'src/a.ts'}}]});
 const {page,emit}=await workbench(t,{turns:[turn('one','read'),turn('two','edit')],respond:({path})=>{
   if(path.endsWith('/supervisor/graph'))return null;
   if(path.endsWith('/background-jobs'))return [];
   if(path.endsWith('/project-history'))return {scope:{},turns:[],next:0};
   if(path.includes('/supervisor/'))return {revision:0,paths:[]};
 }});
 await page.locator('.graph-switch [data-view=canvas]').click();
 const canvas=page.locator('.live-world');
 const path=kind=>canvas.locator('path[data-kind="'+kind+'"]');
 await path('sequence').waitFor({state:'attached'});
 assert.ok(await path('sequence').evaluate(el=>el.getTotalLength()>0&&getComputedStyle(el).stroke!=='none'));
 assert.equal(await canvas.locator('.turn-node').count(),2);
 assert.equal(await path('revisit').count(),1);
 await canvas.getByLabel('展开第 1 轮调用').click();
 assert.equal(await canvas.locator('.live-box').count(),2);
 assert.match(await canvas.locator('.live-root').innerText(),/two/);
 emit({seq:1,type:'turn',turn:turn('three','write')});
 await canvas.locator('[data-turn="three"]').waitFor();
 assert.equal(await canvas.locator('.turn-node').count(),3);
 assert.equal(await path('sequence').count(),2);
 assert.equal(await canvas.locator('.past-box').count(),1);
 await page.locator('.map-toggle').click();
 assert.equal(await canvas.locator('.live-box').count(),0);
 assert.equal(await path('sequence').count(),2);
 await canvas.locator('[data-turn="one"] .trace-stop').click();
 assert.match(await canvas.locator('.live-root').innerText(),/one/);
 assert.equal(await canvas.locator('.turn-node').count(),3);
 await page.getByText('返回实时',{exact:true}).click();
 assert.match(await canvas.locator('.live-root').innerText(),/three/);
});

test('registered worktrees load automatically, retain older pages on refresh and join only recorded targets',async t=>{
 const turns=[{...common,id:'main',userText:'主线任务'}];
 let merged=false;
 const work=(id,state,parentBranch)=>({id,conversationId:id,title:'分支 '+id,project:'E:/'+id,startedAt:'2026-12-19T10:00:00Z',branch:id,parentBranch,state,status:'done',files:[],count:1});
 const {page,requests}=await workbench(t,{turns,respond:({path,query})=>{
   if(path.endsWith('/project-history')){
     const older=String(query).includes('before=2');
     return {scope:{hasWorktrees:true},next:older?0:2,turns:older?[work('outer','active','')]:[work('inner',merged?'merged':'active','outer')]};
   }
   if(path.endsWith('/supervisor/graph'))return null;
   if(path.endsWith('/background-jobs'))return [];
   if(path.includes('/supervisor/'))return {revision:0,paths:[]};
 }});
 await page.locator('.graph-switch [data-view=canvas]').click();
 const edge=page.locator('.live-world [data-kind="merge"][data-from="inner"][data-to="outer"]');
 await page.locator('[data-turn="inner"]').waitFor({timeout:3500});
 assert.equal(await edge.count(),0);
 merged=true;
 await page.evaluate(()=>window.dispatchEvent(new Event('harness:worktree-changed')));
 await edge.waitFor({timeout:3500});
 assert.equal(await page.locator('.live-world .trace-stop').count(),3);
 await page.locator('.studio .graph-top').getByText('刷新').click();
 await page.waitForFunction(()=>!document.querySelector('.trace-links')?.innerText.includes('正在读取项目记录'));
 assert.equal(await edge.count(),1);
 await page.locator('.project-scope').click();
 assert.equal(await page.locator('.live-world .trace-stop').count(),1);
 assert.ok(!requests.some(r=>r.method==='POST'&&/send|retry|abort/.test(r.path)||r.path.endsWith('/conversations/inner')));
});
