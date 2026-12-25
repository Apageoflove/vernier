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
