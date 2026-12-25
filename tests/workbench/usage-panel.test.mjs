import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {workbench} from './alignment-ui-fixture.mjs';

test('context panel reproduces counted usage, tracks live changes and isolates sessions',async t=>{
  const at='2026-12-20T12:00:00Z';
  const common={conversationId:'alpha',turnId:'a',modelId:'local',stage:'main',cacheReported:true,at,tokensReported:true,cacheWrite:0};
  const steps=[{...common,id:'first',input:50000,cacheRead:5000,output:30000,ttftMs:3000,llmMs:120000},
    {...common,id:'second',input:85347,cacheRead:2674,output:42073,ttftMs:3000,llmMs:162930}];
  const counts={input:135347,cacheRead:7674,cacheWrite:0,output:72073,steps:2};
  const summary={...counts,conversationId:'alpha',byTurn:[{...counts,turnId:'a',decodeMs:282930,decodeTokens:72073}]};
  const timing={total:348000,queue:0,launch:0,approval:6000,tool:0,model:276000,unknown:66000};
  const {page,emit,requests}=await workbench(t,{
    turns:[{id:'a',conversationId:'alpha',status:'done',userText:'核对本轮用量',blocks:[],startedAt:at,endedAt:at,attachments:[],usage:{contextTokens:136200}}],
    respond:({path})=>{
      if(path.endsWith('alpha/usage'))return summary;
      if(path.endsWith('alpha/usage/requests'))return {conversationId:'alpha',steps,timings:[{turnId:'a',timing}]};
    }
  });
  assert.ok(!requests.some(r=>r.path.endsWith('/usage/requests')));
  await page.evaluate(()=>{
    const c=H.current();
    H.state.turns[0].modelId=c.modelId;
    H.state.settings.compaction={enabled:true,thresholdPercent:80};
    c.compactionPolicy={enabled:true,percent:80,modelId:c.modelId,effectiveWindow:600000,thresholdTokens:480000};
    H.composer.sync();
  });
  const ring=page.locator('#ctx-ring');
  const panel=page.locator('#compact-info');
  await ring.hover();
  await panel.getByText('5.4%',{exact:true}).waitFor();
  const text=await panel.innerText();
  for(const value of ['463.8K','77%','136.2K / 600K','215.1K','254.7 tokens/s','215,094','143,021','7,674','135,347','72,073','2 次','282.93秒'])assert.ok(text.includes(value),value+text);
  const capture=async name=>{
    if(process.env.VERNIER_CAPTURE)await panel.screenshot({path:join(process.env.VERNIER_CAPTURE,name+'.png')});
  };
  await capture('usage-light');
  await panel.getByRole('button',{name:'最近请求'}).click();
  assert.match(await panel.innerText(),/130,094/);
  await panel.locator('.usage-calls summary').click();
  assert.equal(await panel.locator('.usage-request').count(),1);
  await panel.getByRole('button',{name:'本轮'}).click();
  assert.equal(await panel.locator('.usage-request').count(),2);
  await panel.locator('.usage-calls summary').click();
  emit({type:'usage_live',seq:1,conversationId:'alpha',turnId:'a',tokensPerSecond:42.6,outputTokens:99});
  await panel.getByText('42.6 tokens/s',{exact:true}).waitFor();
  await page.evaluate(()=>document.documentElement.dataset.theme='dark');
  await page.setViewportSize({width:390,height:680});
  await page.waitForTimeout(180);
  const size=await panel.boundingBox();
  assert.ok(size&&size.x>=0&&size.y>=0&&size.x+size.width<=390&&size.y+size.height<=680);
  assert.ok(await panel.evaluate(e=>e.scrollWidth<=e.clientWidth+1));
  await capture('usage-dark');
  await page.keyboard.press('Escape');
  await panel.waitFor({state:'hidden'});
  await page.evaluate(()=>H.actions.open('beta'));
  await ring.focus();
  await panel.locator('.usage-body').waitFor();
  assert.doesNotMatch(await panel.innerText(),/215,094|463.8K|42.6 tokens/);
});

test('an older HTTP snapshot cannot overwrite a live step while opening the panel',async t=>{
  const pending=Promise.withResolvers();
  const loaded=Promise.withResolvers();
  const counts={input:30,output:8,cacheRead:0,cacheWrite:0,steps:1};
  const initial={...counts,conversationId:'alpha',byTurn:[{...counts,turnId:'a'}]};
  const first={...counts,id:'one',conversationId:'alpha',turnId:'a',modelId:'local',stage:'main',at:new Date().toISOString()};
  const {page,emit}=await workbench(t,{respond:async({path})=>{
    if(path.endsWith('alpha/usage'))return initial;
    if(path.endsWith('alpha/usage/requests')){
      loaded.resolve();
      await pending.promise;
      return {conversationId:'alpha',steps:[first],timings:[]};
    }
  }});
  await page.locator('#ctx-ring').hover();
  await loaded.promise;
  const updated={...counts,input:60,output:16,steps:2};
  const summary={...updated,conversationId:'alpha',byTurn:[{...updated,turnId:'a'}],context:{usedTokens:12984}};
  const event={type:'usage_step',conversationId:'alpha',turnId:'a',step:{...first,id:'two'},summary};
  emit({...event,seq:1});
  const panel=page.locator('#compact-info');
  try{await panel.locator('.usage-total').getByText('76',{exact:true}).waitFor();
  }finally{pending.resolve();}
  await panel.getByText(/2 次/).waitFor();
  assert.match(await panel.locator('.usage-total').innerText(),/76/);
  assert.match(await panel.locator('.usage-window').innerText(),/13K/);
  emit({...event,seq:2});
  await panel.locator('.usage-calls summary').click();
  await page.waitForFunction(()=>document.querySelectorAll('.usage-request').length===2);
});
