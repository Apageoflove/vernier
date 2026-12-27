import test from 'node:test';
import assert from 'node:assert/strict';
import {workbench,modelId} from './alignment-ui-fixture.mjs';
test('Bot changes defaults and active chat independently, renders Markdown and keeps the Coding draft private',async t=>{
 let active=null,base=null;
 const {page,requests,input}=await workbench(t,{respond:({path,body})=>{
   if(path==='/api/chat/assistant')return {settings:{mainModelId:base}};
   if(path==='/api/chat/bot')return {status:{enabled:false}};
   if(path==='/api/chat/assistant/settings'){base=body.mainModelId;return {settings:{mainModelId:base}};}
   if(path==='/api/chat/assistant/conversations')return active={id:'assistant-chat',title:'问答',modelId:body.modelId,origin:'assistant:app',revision:4};
   if(path.endsWith('/assistant-chat/update')){assert.equal(body.expectedRevision,4);return active={...active,modelId:body.modelId,revision:5};}
   if(path.endsWith('/assistant-chat'))return {conversation:active,turns:[{id:'bot-answer',conversationId:active.id,userText:'机器人',status:'done',blocks:[{kind:'text',text:'**已收到**'}]}]};
 }});
 await input.fill('保留在主窗口');
 await page.click('#mode-switch [data-mode=assistant]');
 const picker=page.locator('#bot-model');
 await page.waitForFunction(()=>!document.querySelector('#bot-model')?.disabled);
 await page.locator('.bot-model-row .h-select-btn').click();
 await page.getByRole('option',{name:/deepseek/}).first().click();
 await page.waitForFunction(()=>!document.querySelector('#bot-model')?.disabled);
 assert.equal(base,modelId);
 await page.fill('#bot-message','机器人');
 await page.press('#bot-message','Control+Enter');
 await page.locator('.bot-answer strong').waitFor({timeout:3000});
 for (const baseSize of [14,11,20,14]) {
   const sizes=await page.evaluate(n=>{
     document.documentElement.style.setProperty('--ui-font-size',n+'px');
     return ['#input','#bot-message','.bot-out','.bot-answer strong','.bot-title strong','.bot-channel'].map(selector=>parseFloat(getComputedStyle(document.querySelector(selector)).fontSize));
   },baseSize);
   const copy=Math.max(11,baseSize-1);
   assert.deepEqual(sizes,[baseSize,copy,copy,copy,baseSize+1,Math.max(11,baseSize-2)]);
 }
 assert.equal(active.modelId,modelId);
 assert.equal(await input.inputValue(),'保留在主窗口');
 assert.equal(requests.find(x=>x.path.endsWith('/assistant-chat/send')).body.text,'机器人');
 await picker.selectOption('',{force:true});
 await page.locator('#bot-default').waitFor({timeout:2500});
 assert.equal(active.modelId,null);
 assert.equal(base,modelId);
 await page.click('#bot-new');
 assert.equal(await picker.inputValue(),modelId);
 assert.equal(requests.filter(x=>x.path.endsWith('/alpha/update')).length,0);
});
test('Bot brief is local and scoped, cites actual sources and never sends an excerpt',async t=>{
 const turns=[{id:'one',conversationId:'alpha',status:'done',userText:'来源问题',blocks:[
  {kind:'text',id:'progress',text:'中间步骤'},
  {kind:'text',id:'answer',text:'当前要求可以结案。\n验证实现范围和证据。\n- 项目中仍有待检查的步骤。\n[Git 官方文档](https://git-scm.com/docs/git-worktree) [隐藏](javascript:alert)'}]}];
 const {page,input,sends}=await workbench(t,{turns,respond:({path})=>{
   if(path==='/api/chat/assistant')return {settings:{}};
   if(path==='/api/chat/bot')return {status:{enabled:false}};
 }});
 await input.fill('编程草稿');
 await page.click('#mode-switch [data-mode=assistant]');
 const brief=page.locator('.bot-bulletin');
 assert.equal(await brief.isVisible(),true);
 assert.match(await brief.innerText(),/验证实现范围/);
 assert.doesNotMatch(await brief.innerText(),/中间步骤|编程草稿|可以结案/);
 assert.deepEqual(await brief.locator('a').evaluateAll(links=>links.map(a=>a.href)),['https://git-scm.com/docs/git-worktree']);
 await brief.locator('.bot-citations button').click();
 assert.equal(await input.inputValue(),'编程草稿');
 await page.fill('#bot-message','独立问题');
 assert.equal(await brief.isVisible(),false);
 await page.click('#bot-brief');
 assert.equal(await page.locator('#bot-message').inputValue(),'独立问题');
 await page.evaluate(()=>H.actions.open('beta'));
 assert.doesNotMatch(await brief.innerText(),/验证实现范围/);
 assert.equal(sends().length,0);
});
