// Exercise real shipped Svelte bundles in offline Chromium with the mixed shape of long replayed turns.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {messagePage} from './next-message-fixture.mjs';
import {workbench} from './alignment-ui-fixture.mjs';

/** Load the compiled workspace plus the real activity projection and Markdown dependencies. */
async function historyPage(t){
  const workbench=new URL('../../workbench/',import.meta.url);
  const page=await messagePage(t,{scripts:['vendor/marked.umd.js','vendor/purify.min.js','presentation.js']});
  await page.addStyleTag({path:fileURLToPath(new URL('components.css',workbench))});
  await page.evaluate(()=>{
    document.documentElement.dataset.presentation='v1';
    H.state.currentId='history';
    H.state.convs.set('history',{id:'history',origin:'user'});
    H.state.settings={features:{turnReview:true,deliverySummary:true}};
    window.calls=[];
    H.panels={showTurnReview:(...args)=>calls.push(args),showChange:(...args)=>calls.push(args)};
    H.actions={isLastTurn:()=>true};
    H.planReviewState=()=> 'approve';
    H.questionAnswerPending=()=>false;
    H.current=()=>H.state.convs.get('history');
    window.draw=(blocks,status='aborted',id='long')=>{
      const turn={id,status,conversationId:'history',userText:'原始要求',blocks,
        verification:{state:'failed',checks:[{command:'node --test',exitCode:1}]}};
      H.state.turns=[turn];
      const article=H.renderTurn(turn);
      if(!article.isConnected)document.querySelector('#chat').append(article);
      return article;
    };
  });
  return page;
}

test('an aborted 843-block turn defers changes, old progress and trace while preserving actions and original order',async t=>{
  const page=await historyPage(t);
  const initial=await page.evaluate(()=>{
    const blocks=[];
    for(let i=0;i<502;i++){
      blocks.push({kind:'change',id:'change-'+i,change:{path:'src/file-'+i,patch:'@@ -1 +1 @@\n-old\n+new'}});
      if(i<229)blocks.push({kind:'tool',id:'tool-'+i,name:'read',status:i===100?'error':'done',args:{},result:'result '+i});
      if(i<57)blocks.push({kind:'thinking',id:'thought-'+i,text:'PRIVATE'});
      if(i%10===0)blocks.push({kind:'text',id:'progress-'+i,text:i===500?'**最后结论**':'进度 '+i});
    }
    blocks.splice(7,0,{kind:'approval',id:'approval',toolName:'edit',decision:'pending',approvalId:'ap',summary:'请核对文件'});
    blocks.splice(120,0,{kind:'question',id:'question',questionId:'q',question:'确认下一步？',choices:['继续核对']});
    blocks.splice(260,0,{kind:'notice',id:'notice:steer:user2',text:'补充说明：保留用户输入'});
    blocks.splice(370,0,{kind:'error',id:'error',message:'中止原因'});
    const el=draw(blocks);
    return {nodes:el.querySelectorAll('*').length,count:blocks.length,steps:el.querySelectorAll('.activity-steps li').length};
  });
  t.diagnostic('initial '+JSON.stringify(initial));
  assert.equal(initial.count,843);
  assert.ok(initial.nodes<300,'initial DOM must be bounded, got '+initial.nodes);
  assert.equal(initial.steps,0);
  const article=page.locator('article[data-turn-id=long]');
  for(const selector of ['.user-text','.approval-actions .primary','.question-choice','.tool.st-error','.blk.error',
    '.verification-evidence summary','.turn-review-button','.foot-undo','.foot-continue','[data-block-id="progress-500"] strong']){
    assert.equal(await article.locator(selector).first().isVisible(),true,selector);
  }
  assert.deepEqual(await article.locator('.user-text').allTextContents(),['原始要求','保留用户输入']);
  assert.equal(await article.locator('[data-block-id="progress-500"] strong').innerText(),'最后结论');
  await article.locator('.turn-review-button').click();
  assert.deepEqual(await page.evaluate(()=>calls),[['history','long']]);
  const process=article.locator('details.turn-process');
  assert.ok(await process.count()>0&&await process.count()<=6);
  assert.match(await process.first().locator('summary').innerText(),/较早过程/);
  assert.equal(await article.locator('[data-block-id="change-0"]').count(),0);
  await page.evaluate(()=>{
    const t=H.state.turns[0],b=t.blocks.find(x=>x.id==='progress-0');
    b.text='折叠时更新';H.patchBlock(document.querySelector('article.turn'),t,b);
  });
  assert.equal(await article.locator('[data-block-id="progress-0"]').count(),0);
  await process.first().locator('summary').press('Enter');
  const first=article.locator('[data-block-id="change-0"]');
  await first.waitFor();
  await first.press('Enter');
  assert.deepEqual(await page.evaluate(()=>calls.at(-1)),['long','change-0']);
  assert.equal(await article.locator('[data-block-id="progress-0"]').innerText(),'折叠时更新');
  assert.equal(await page.evaluate(()=>{
    const t=H.state.turns[0],el=document.querySelector('article.turn'),node=document.activeElement;
    t.blocks.find(b=>b.id==='progress-0').text='展开时更新';
    return H.renderTurn(t)===el&&node===document.activeElement&&node.dataset.blockId==='change-0';
  }),true);
  assert.equal(await article.locator('[data-block-id="progress-0"]').innerText(),'展开时更新');
  await process.evaluateAll(rows=>rows.forEach(row=>{row.open=true;}));
  await page.waitForFunction(()=>document.querySelectorAll('article.turn .blocks [data-block-id]').length===843);
  assert.equal(await article.evaluate(el=>{
    const ids=[...el.querySelectorAll('.blocks [data-block-id]')].map(x=>x.dataset.blockId);
    return H.state.turns[0].blocks.every((b,i)=>ids[i]===b.id)&&!el.textContent.includes('PRIVATE');
  }),true);
  await article.locator('.operator-flow > summary').click();
  await article.locator('.activity-steps li').first().waitFor();
  assert.equal(await article.locator('.activity-steps li').count(),229);
  assert.equal(await article.locator('.activity-file').count(),502);
  await article.locator('.activity-file').first().click();
  assert.deepEqual(await page.evaluate(()=>calls.at(-1)),['long','change-0']);
  await article.locator('.operator-flow > summary').click();
  await article.locator('.activity-file').first().waitFor({state:'detached'});
  await process.first().locator('summary').click();
  await first.waitFor({state:'detached'});
});

/** Keep the same 679 calls, 86 summaries and 77 text blocks across completion and cold replay. */
function toolReplay(background=false){
  const blocks=[];
  for(let i=0;i<679;i++){
    const name=background&&i%20===0?'background_shell':'read';
    blocks.push({kind:'tool',id:'op-'+i,name,status:'done',args:{},result:'输出 '+i});
    if(i<86)blocks.push({kind:'thinking',id:'thinking:summary:'+i,text:'过程摘要 '+i});
    if(i%9===0||i===678)blocks.push({kind:'text',id:'reply-'+i,text:i===678?'最终答复':'阶段 '+i});
  }
  return blocks;
}

test('842 completed blocks keep the last answer and plan anchor, and reveal a late denial in a closed segment',async t=>{
  const page=await historyPage(t);
  const initial=await page.evaluate(blocks=>{
    const article=draw(blocks,'done');
    return {nodes:article.querySelectorAll('*').length,count:blocks.length,groups:article.querySelectorAll('.turn-process').length};
  },toolReplay());
  t.diagnostic('completed '+JSON.stringify(initial));
  assert.equal(initial.count,842);
  assert.equal(initial.groups,1);
  assert.ok(initial.nodes<150);
  const article=page.locator('article[data-turn-id=long]');
  assert.equal(await article.locator('.blk.text').innerText(),'最终答复');
  assert.equal(await article.locator('.tool,.think,.activity-steps li').count(),0);
  await page.evaluate(()=>{
    const turn=H.state.turns[0],tool=turn.blocks.find(b=>b.id==='op-310');
    tool.status='denied';
    H.patchBlock(document.querySelector('article.turn'),turn,tool);
    turn.planReview={kind:'draft'};
    H.renderTurn(turn);
  });
  assert.equal(await article.locator('.tool.st-denied').isVisible(),true);
  assert.equal(await article.locator('.plan-controls .primary').isVisible(),true);
  assert.deepEqual(await article.locator('.blk.text').allInnerTexts(),['阶段 0','最终答复']);
  assert.equal(await article.locator('.activity-steps li').count(),0);
  await article.locator('.operator-flow > summary').press('Enter');
  await article.locator('.activity-steps li').first().waitFor();
  assert.equal(await article.locator('.activity-steps li').count(),679);
  await article.locator('.turn-process > summary').first().press('Space');
  await article.locator('.think-body').first().waitFor();
  assert.equal(await article.locator('.think-body').first().innerText(),'过程摘要 0');
  assert.equal(await article.locator('[data-block-id="op-0"] .tool-head').isVisible(),true);
});

test('48-block history stays compatible and an open live tool keeps keyboard focus on completion',async t=>{
  const page=await historyPage(t);
  await page.evaluate(()=>{
    const tools=Array.from({length:49},(_,i)=>({kind:'tool',id:'read-'+i,name:'read',status:'done',args:{},result:'文件 '+i}));
    draw(tools.slice(0,48),'done','compact');
    draw([...tools,{kind:'text',id:'stream',text:'正在'}],'running','live');
  });
  const small=page.locator('[data-turn-id="compact"]'),live=page.locator('[data-turn-id="live"]');
  assert.equal(await small.locator('.turn-process .tool-head').count(),48);
  assert.equal(await small.locator('.turn-process > summary').innerText(),'过程 · 48 次工具调用');
  assert.equal(await small.locator('.activity-steps li').count(),48);
  assert.equal(await live.locator('.tool-head').count(),49);
  assert.equal(await live.locator('.activity-steps li').count(),0);
  const head=live.locator('[data-block-id="read-12"] .tool-head');
  await head.press('Enter');
  assert.equal(await page.evaluate(()=>{
    const t=H.state.turns[0],node=document.activeElement,b=t.blocks.at(-1);
    b.text+='处理';
    H.patchBlock(node.closest('article'),t,b,{streaming:true});
    return document.activeElement===node;
  }),true);
  assert.equal(await live.locator('[data-block-id="stream"]').innerText(),'正在处理');
  await page.evaluate(()=>{
    const t=H.state.turns[0];
    t.status='done';
    H.renderTurn(t);
  });
  assert.equal(await head.isVisible(),true,'a disclosure containing the focused live tool must stay open');
  assert.equal(await head.evaluate(el=>document.activeElement===el&&el.getAttribute('aria-expanded')==='true'),true);
  assert.equal(await live.locator('.tool.open .detail-pre').last().innerText(),'文件 12');
});

test('ten-turn cold replay leaves native typing intact and background anchors available to the task monitor',async t=>{
  const turns=Array.from({length:10},(_,i)=>({
    id:'turn-'+i,conversationId:'alpha',userText:'输入 '+i,status:i<6?'done':'aborted',attachments:[],
    blocks:i<6?[{kind:'text',id:'short',text:'完成'}]:toolReplay(true),
  }));
  const {page,input,sends}=await workbench(t,{turns});
  await input.pressSequentially('cold-replay');
  assert.equal(await input.inputValue(),'cold-replay');
  assert.equal(sends().length,0);
  const chat=page.locator('#chat');
  assert.equal(await chat.locator('article.turn').count(),10);
  assert.equal(await chat.locator('.st-aborted .blk.text').count(),4);
  const nodes=await chat.locator('article.turn *').count();
  t.diagnostic('10 replayed turns, '+nodes+' initial elements');
  assert.ok(nodes<900,'inactive monitor should not pin every historical background call');
  assert.equal(await chat.locator('.tool,.activity-steps li').count(),0);
  assert.equal(await page.evaluate(()=>{
    H.state.settings.features.taskMonitor=true;
    const last=H.state.turns.at(-1);
    H.renderTurn(last);
    return H.focusTurnBlock(last.id,'op-20')&&document.activeElement.dataset.blockId==='op-20';
  }),true);
  assert.equal(await input.inputValue(),'cold-replay');
});

test('completed turns show only the main answer by default, but keep navigation, decisions and failed runs',async t=>{
  const blocks=[{kind:'text',id:'intro',text:'进度说明'},
    {kind:'tool',id:'tool',name:'read',args:{},status:'done',result:'file'},
    {kind:'subagent',id:'child',status:'done',agentType:'verify',description:'审查',summary:'子任务结果',childTurns:[]},
    {kind:'text',id:'answer',text:'最终结论'}];
  const turns=['done','running','error','incomplete'].map((status,i)=>({id:'r'+i,conversationId:'alpha',
    userText:'问题 '+i,status,startedAt:'2026-12-24T00:00:00Z',endedAt:'2026-12-24T00:01:00Z',attachments:[],blocks}));
  const {page}=await workbench(t,{turns});
  const turn=page.locator('[data-turn-id="r0"]').first();
  const toggle=turn.locator('.turn-steps');
  assert.deepEqual((await turn.locator('.blocks > :visible').allTextContents()).map(x=>x.trim()),['最终结论']);
  assert.equal(await turn.locator('.foot-meta').isVisible(),false);
  for(const id of ['r1','r2']) assert.equal(await page.locator('[data-turn-id="'+id+'"] [data-block-id="intro"]').first().isVisible(),true);
  await toggle.click();
  assert.equal(await turn.locator('[data-block-id="intro"]').isVisible(),true);
  assert.equal(await turn.locator('.foot-meta').isVisible(),true);
  await toggle.click();
  assert.equal(await page.evaluate(()=>H.focusTurnBlock('r0','intro')),true);
  assert.equal(await turn.locator('[data-block-id="intro"]').isVisible(),true);
  assert.equal(await page.locator('[data-turn-id="r3"] .turn-steps').first().getAttribute('aria-expanded'),'false');
});

test('conversation outline previews and bookmarks real turn IDs, pages backwards and keeps the unsent draft',async t=>{
  const turns=Array.from({length:203},(_,i)=>({id:'outline-'+i,conversationId:'alpha',userText:'我的问题 '+i,
    status:'done',attachments:[],blocks:[{id:'answer',kind:'text',text:'回答 '+i}]}));
  const {page,input,sends}=await workbench(t,{turns});
  await input.fill('草稿');
  const ticks=page.locator('.turn-tick');
  assert.equal(await ticks.count(),203);
  assert.equal(await page.locator('#chat [data-turn-id="outline-0"]').count(),0);
  await ticks.first().hover();
  await page.locator('.turn-peek').waitFor({state:'visible',timeout:2500});
  assert.equal(await page.locator('.turn-visit strong').innerText(),'我的问题 0');
  assert.equal(await page.locator('.turn-visit span').innerText(),'回答 0');
  await page.locator('.turn-save').click();
  assert.equal(await page.evaluate(()=>localStorage.getItem('vernier.turnMarks.v1.alpha')),'["outline-0"]');
  await page.locator('.turn-visit').click();
  assert.equal(await page.locator('#chat [data-turn-id="outline-0"]').count(),1);
  assert.equal(await input.inputValue(),'草稿');
  assert.equal(sends().length,0);
  await ticks.first().focus();
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.locator('.turn-visit strong').innerText(),'我的问题 1');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.turn-peek').isVisible(),false);
  await page.evaluate(()=>H.actions.open('beta'));
  assert.equal(await ticks.count(),0);
  await page.evaluate(()=>H.actions.open('alpha'));
  assert.equal(await page.locator('.turn-tick.marked').count(),1);
});

test('narrow sidebar keeps summaries and blockers on one line, with full keyboard and pointer previews',async t=>{
  const {page}=await workbench(t,{turns:[]});
  const summary='梳理项目结构 · 优化数据的处理';
  await page.evaluate(summary=>{
    const c=H.state.convs.get('alpha');
    H.state.convs.set('alpha',{...c,sidebarTitle:summary,assessment:{verification:'unverified',blocked:2,delivered:false,reasons:['PowerShell']}});
    H.sidebar.render();
  },summary);
  const row=page.locator('#conv-list .conv[data-id="alpha"]').first();
  await row.waitFor();
  for(const size of [11,14,20]){
    await page.evaluate(n=>document.documentElement.style.setProperty('--ui-font-size',n+'px'),size);
    assert.ok(await row.evaluate(el=>{
      const title=el.querySelector('.conv-title'),badge=el.querySelector('.conv-status');
      return title.clientWidth>30 && getComputedStyle(title).whiteSpace==='nowrap'
        && title.clientHeight<=Math.ceil(parseFloat(getComputedStyle(title).lineHeight))
        && Math.abs(title.getBoundingClientRect().y-badge.getBoundingClientRect().y)<10 && el.scrollWidth<=el.clientWidth+1;
    }));
  }
  const preview=page.locator('.conv-preview');
  await row.hover();
  await preview.waitFor();
  assert.ok((await preview.textContent()).includes(summary));
  await page.keyboard.press('Escape');
  await preview.waitFor({state:'hidden'});
  await page.mouse.move(1,1);
  await page.keyboard.press('Tab');
  await row.focus();
  await preview.waitFor();
  assert.match(await preview.textContent(),/受阻 2 项/);
  await page.keyboard.press('Tab');
  await preview.waitFor({state:'hidden'});
});
