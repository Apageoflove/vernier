// Compile the actual client and exercise Svelte updates in an isolated browser DOM, without a backend.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root=fileURLToPath(new URL('../../',import.meta.url));
const source=join(root,'presentation');
const modules=resolve(process.env.TRUTINA_UI_MODULES||join(source,'node_modules'));
const require=createRequire(join(modules,'entry.cjs'));
const {JSDOM}=require('jsdom');
const {compile}=require('svelte/compiler');
const {build}=require('esbuild');
const read=path=>readFileSync(path,'utf8');

/** Build just the tested client entry in memory using the shipped compiler flags. */
async function client(entry){
  const result=await build({stdin:{contents:entry,resolveDir:source},bundle:true,format:'iife',platform:'browser',target:'es2022',
    write:false,nodePaths:[modules],conditions:['browser','production'],logLevel:'silent',
    plugins:[{name:'svelte',setup(builder){
      builder.onLoad({filter:/\.svelte$/},({path})=>{
        const built=compile(read(path),{filename:basename(path),generate:'client',runes:true,dev:false});
        assert.deepEqual(built.warnings.map(w=>w.message),[]);
        return {contents:built.js.code,loader:'js'};
      });
    }}]});
  return result.outputFiles[0].text;
}
/** Load the real local markdown, sanitizer, highlighter, and workbench icon helpers. */
function browser(t,code){
  const {window:w}=new JSDOM('<main id="chat-view"><div id="chat-scroll"><div id="chat"></div></div></main>',
    {runScripts:'outside-only',url:'http://127.0.0.1/',pretendToBeVisual:true});
  t.after(async()=>{
    // Let removal observers unmount their view trees before jsdom removes the document.
    w.document.body.replaceChildren();
    await new Promise(r=>setTimeout(r,0));
    w.close();
  });
  w.H={state:{turns:[],currentId:'c',convs:new Map(),settings:{features:{}}},actions:{},api:{},panels:{},composer:{},ui:{openTools:new Set()}};
  for(const file of ['vendor/marked.umd.js','vendor/purify.min.js','vendor/highlight.min.js','ui.js']) w.eval(read(join(root,'workbench',file)));
  w.eval(code);
  return w;
}
test('chat source compiles in runes mode without HTML sinks or a dependency on the prior renderer',()=>{
  const names=readdirSync(source).filter(name=>/^Chat.*\.svelte$|^chat-.*\.ts$/.test(name));
  assert.ok(names.includes('ChatMarkdown.svelte'));
  for(const name of names){
    const code=read(join(source,name));
    assert.doesNotMatch(code,/render\.js|@ts-nocheck|\{@html|innerHTML\s*=|insertAdjacentHTML/);
    if(name.endsWith('.svelte')) assert.deepEqual(compile(code,{filename:name,generate:'client',runes:true,dev:false}).warnings.map(w=>w.message),[]);
  }
});
test('Markdown sanitizes links, remote images, highlighted code, tables, and degrades to text',async t=>{
  const code=await client(`import {mount,flushSync} from 'svelte';import Md from './ChatMarkdown.svelte';
    window.draw=text=>flushSync(()=>mount(Md,{target:document.querySelector('#chat'),props:{H:window.H,text}}))`);
  const w=browser(t,code),doc=w.document;
  let copied='';
  w.H.copy=text=>{copied=text;};
  w.draw(['<style>a{}</style><script>bad()</script><img onerror="bad()" src="https://example.org/img" alt="remote">',
    '<a href="javascript:bad()">x</a><img data-src="javascript:bad()" src="javascript:bad()">','',
    '|a|b|','|---|---|','|1|2|','','```js','const x = 1;','```'].join('\n'));
  assert.equal(doc.querySelector('.md script,.md style,.md [onerror],.md [href^="javascript:"],.md img[src^="https:"]'),null);
  assert.equal(doc.querySelector('a[href^="https:"]').rel,'noopener noreferrer');
  assert.equal(doc.querySelector('.table-wrap td').textContent,'1');
  assert.ok(doc.querySelector('.code-block code.hljs span'));
  doc.querySelector('[aria-label="复制代码"]').click();
  assert.equal(copied,'const x = 1;\n');
  w.DOMPurify=undefined;
  w.draw('<b>unsafe</b>');
  assert.equal(doc.querySelector('.md.plain').textContent,'<b>unsafe</b>');
});
test('a growing large fence stays copyable and gains full highlighting on completion',async t=>{
  const w=await cards(t,'ChatBlock'),doc=w.document;
  const source='const s = "<script>hello</script>";\n'.repeat(82);
  const b={kind:'text',id:'stream',text:'~~~js\n'+source+'~~~'};
  let copied;
  w.H.copy=text=>{copied=text};
  const instance=w.draw({b,ctx:{running:true}});
  assert.equal(doc.querySelector('.code-block code').textContent,source);
  assert.equal(doc.querySelector('.code-block code span, .code-block script'),null);
  doc.querySelector('[aria-label="复制代码"]').click();
  assert.equal(copied,source);
  instance.patch(b,{running:false});
  await new Promise(resolve=>setTimeout(resolve,0));
  assert.ok(doc.querySelector('.code-block code.hljs span'));
  assert.equal(doc.querySelector('.code-block code').textContent,source);
  assert.equal(doc.querySelector('.code-block script'),null);
});
/** Mount the actual card component with a typed host boundary and explicit event context. */
async function cards(t,name){
  const code=await client(`import {mount,flushSync,unmount} from 'svelte';import View from './${name}.svelte';
    window.dispose=unmount;
    window.draw=props=>flushSync(()=>mount(View,{target:document.querySelector('#chat'),props:{H:window.H,...props}}))`);
  return browser(t,code);
}
test('interactive cards preserve busy state, keyboard choices, impact and long output',async t=>{
  const w=await cards(t,'ChatAction'),H=w.H,doc=w.document,ctx={conversationId:'c',turnId:'t',running:true};
  const calls=[];
  H.api.approval=async (...args)=>calls.push(args);
  H.composer.focus=()=>calls.push('focus');
  H.actions.answerQuestion=(_,id,choice)=>calls.push([id,choice]);
  H.questionAnswerPending=()=>false;
  w.draw({ctx,b:{id:'a',kind:'approval',approvalId:'approval',toolName:'shell',decision:'pending',impact:{files:105,targets:['p']}}});
  assert.ok(doc.querySelector('.approval-impact.warn'));
  assert.equal(doc.querySelectorAll('.approval-actions button').length,2);
  const approve=doc.querySelector('.approval-actions button');
  approve.click();approve.click();
  await Promise.resolve();
  assert.deepEqual(calls,[['approval','allow']]);
  w.draw({ctx,direct:true,b:{id:'q',kind:'question',questionId:'question',choices:['yes','no']}});
  doc.querySelector('.question-choice').click();
  assert.deepEqual(calls.at(-1),['question','yes']);
  w.draw({ctx,b:{id:'x',kind:'tool',name:'bash',args:{command:'pwd'},status:'done',result:'x'.repeat(8200)}});
  doc.querySelector('.tool-head').click();
  await Promise.resolve();
  assert.equal(doc.querySelector('.term-out').textContent.length,8000);
  doc.querySelector('.term .link-btn').click();
  await Promise.resolve();
  assert.equal(doc.querySelector('.term-out').textContent.length,8200);
});
test('media controls release local URLs and bind decisions to their owner',async t=>{
  const w=await cards(t,'ChatMedia'),H=w.H,doc=w.document,ctx={conversationId:'c'};
  const urls=[],calls=[];
  w.URL.createObjectURL=()=> 'blob:'+urls.push(1);
  w.URL.revokeObjectURL=()=>urls.pop();
  H.lightbox=(media,index)=>calls.push([media.length,index]);
  H.attach={formatDuration:n=>String(n)};
  const atts=[{kind:'image',name:'a',mime:'image/png',dataBase64:'AQ=='},{kind:'video',name:'v',durationSec:1,frames:[{atSec:0,mime:'image/jpeg',dataBase64:'Ag=='}]}];
  const mounted=w.draw({ctx,attachments:atts});
  doc.querySelector('.att-chip-video').click();
  assert.deepEqual(calls,[[2,1]]);
  assert.equal(urls.length,2);
  await w.dispose(mounted);
  assert.equal(urls.length,0);
  H.api.videoDecision=async body=>{calls.push(body.decision);return {decision:'approved'};};
  w.draw({ctx,b:{id:'movie',kind:'video_preview',stage:'preview',title:'preview',slug:'s',decision:'pending',budgetCap:1,costEstimate:0}});
  doc.querySelector('.video-card .primary').click();
  await new Promise(r=>setTimeout(r,0));
  assert.equal(calls.at(-1),'approve');
  assert.match(doc.querySelector('.video-card').textContent,/已确认/);
});
test('research plans require local confirmation and are fetched only on demand',async t=>{
  const w=await cards(t,'ChatResearch'),H=w.H,doc=w.document,ctx={conversationId:'c'},calls=[];
  H.api.research=async(id,run)=>{calls.push([id,run]);return {status:'awaiting_approval',question:'?',tasks:[],candidates:[],plans:[{version:1,markdown:'<script>blocked</script>',digest:'digest'}]};};
  w.draw({ctx,b:{kind:'notice',id:'research:r'}});
  const details=doc.querySelector('.research-card');
  assert.equal(calls.length,0);
  details.open=true;details.dispatchEvent(new w.Event('toggle'));
  await new Promise(r=>setTimeout(r,10));
  assert.deepEqual(calls.at(-1),['c','r']);
  assert.equal(doc.querySelector('.research-plan-markdown script'),null);
  assert.ok(doc.querySelector('.approval-actions button').disabled);
});
test('side panel fragments retain line numbers, model source, and planned steps',async t=>{
  const w=await cards(t,'ChatParts'),doc=w.document;
  w.draw({part:'patch',change:{line:4,before:'a',after:'b'}});
  assert.equal(doc.querySelector('.patch .del .ln').textContent,'4');
  w.draw({part:'models',agent:{status:'completed',modelId:'choice',modelSource:'role',responseModel:'served'},tag:'p'});
  assert.match(doc.querySelector('p.agent-choice').textContent,/choice.*角色定义/);
  assert.match(doc.querySelector('p.agent-reported').textContent,/served/);
  w.draw({part:'dock',items:[{status:'in_progress',text:'work'}]});
  assert.equal(doc.querySelector('.todo-dock-title').textContent,'work');
});
test('supervisor cards share a listing and require successful writer settlement or confirmed retry',async t=>{
  const w=await cards(t,'ChatAgent'),H=w.H,doc=w.document,ctx={conversationId:'c',turnId:'t'};
  let reads=0,sends=0;
  H.api.supervisor=async()=>{reads++;return {runs:[{runId:'write',role:'writer',settlement:{outcome:'succeeded',actualCostMicros:123}},
    {runId:'fail',role:'writer',settlement:{outcome:'failed'}}],retryActions:{fail:{tier:'T2',modelId:'next'}}};};
  H.confirm=async()=>true;
  H.api.supervisorRetry=async()=>{sends++;};
  for(const [id,status] of [['write','completed'],['fail','failed']]) w.draw({ctx,b:{kind:'subagent',id:'supervisor:'+id,status}});
  await new Promise(r=>setTimeout(r,0));
  assert.equal(reads,1);
  assert.match(doc.querySelector('.agent-card').textContent,/0\.000123.*交接/);
  const retry=doc.querySelector('.st-failed .approval-actions button');
  retry.click();retry.click();
  await new Promise(r=>setTimeout(r,0));
  assert.equal(sends,1);
  assert.equal(retry.textContent,'重试已提交');
});
test('expert evidence reuses keyed child controls through reordered snapshots and hides private reasoning',async t=>{
  const w=await cards(t,'ChatBlock'),doc=w.document,ctx={conversationId:'c',turnId:'t'};
  const b={id:'agent',kind:'subagent',status:'running',agentType:'test',childTurns:[
    {id:'tool',kind:'tool',name:'read',status:'running',args:{path:'p'}},{id:'private',kind:'thinking',text:'PRIVATE'}]};
  const instance=w.draw({ctx,b,features:{expertCards:true}});
  const evidence=doc.querySelector('.expert-evidence');
  evidence.open=true;evidence.dispatchEvent(new w.Event('toggle'));
  await new Promise(r=>setTimeout(r,0));
  const head=doc.querySelector('.tool-head');
  head.focus();head.click();
  instance.patch({...b,status:'completed',summary:'**report**',childTurns:[...b.childTurns].reverse()},ctx);
  await new Promise(r=>setTimeout(r,0));
  assert.equal(doc.querySelector('.tool-head'),head);
  assert.equal(doc.activeElement,head);
  assert.equal(doc.querySelector('.agent-final strong').textContent,'report');
  assert.doesNotMatch(doc.body.textContent,/PRIVATE/);
});
test('why is lazy, requires a matching receipt and never infers cache hits from prefix structure',async t=>{
  const w=await cards(t,'ChatWhy'),H=w.H,doc=w.document;
  const turn={id:'12345678-1234-1234-1234-123456789012',conversationId:'c',status:'done'};
  const data={schemaVersion:1,turnId:turn.id,conversationId:'c',launch:{sessionOrigin:'user'},dispatches:{items:[]},routes:{items:[]},injections:{items:[]},
    expertRoutes:{items:[{expert:'review',reason:'mode-shadow'}]},result:{provenance:{}},
    usage:{steps:{items:[{stage:'main',cacheRead:8,wirePrefix:{cause:'unchanged',toolBytes:1,systemBytes:2,messageBytes:3}}]}}};
  let reads=0;H.showTurnWhy=true;H.api.why=async()=>{reads++;return data;};
  w.draw({turn});
  assert.equal(reads,0);
  const details=doc.querySelector('.turn-why');
  details.open=true;
  await new Promise(r=>setTimeout(r,10));
  assert.match(details.textContent,/仅建议.*review.*服务未上报.*前缀未变/s);
  assert.doesNotMatch(details.textContent,/服务实报 8/);
  H.api.why=async()=>({...data,turnId:'other',launch:{trigger:'WRONG'}});
  details.dispatchEvent(new w.Event('pricechange'));
  await new Promise(r=>setTimeout(r,0));
  assert.doesNotMatch(details.textContent,/WRONG/);
  assert.match(details.textContent,/前缀未变/);
});
test('delivery receipts escape commands, distinguish unknown exits, and gate continuation by last-turn ownership',async t=>{
  const w=await cards(t,'ChatFooter'),H=w.H,doc=w.document;
  const turn={id:'t',conversationId:'c',status:'incomplete',outcome:'unconfirmed',blocks:[{kind:'change',change:{path:'a',reverted:true}}],
    verification:{state:'failed',checks:[{command:'<img onerror=bad()>',exitCode:null}]}};
  let resumed;
  H.actions.isLastTurn=()=>true;H.actions.continueTurn=t=>resumed=t.id;
  w.draw({turn,receipt:true,locked:false});
  const body=doc.querySelector('.turn-delivery-body');
  assert.match(body.textContent,/运行中断.*结果待确认.*1 个文件.*还原.*退出码 未知/s);
  assert.equal(body.querySelector('img'),null);
  doc.querySelector('.foot-continue').click();
  assert.equal(resumed,'t');
  w.draw({turn,receipt:false,locked:true});
  assert.equal(doc.querySelectorAll('.foot-continue').length,1);
  assert.match(doc.querySelector('.verification-evidence pre').textContent,/退出码 未知/);
});
test('a turn updates only its streaming block, while preserving queued messages, flow, settings, and plan controls',async t=>{
  const w=await cards(t,'ChatTurn'),doc=w.document,H=w.H;
  const blocks=[{id:'a',kind:'text',text:'**stable**'},{id:'b',kind:'text',text:'alpha'},{id:'notice:steer:next',kind:'notice',text:'补充说明：old'}];
  const turn={id:'t',conversationId:'c',status:'running',userText:'first',messages:[{id:'initial'},{id:'next',text:'queued'}],blocks};
  H.state.turns=[turn];H.planReviewState=()=> 'approve';
  const instance=w.draw({initial:turn});
  const before=doc.querySelector('.blocks strong'),tail=doc.querySelector('[data-block-id="b"] .md'),flow=doc.querySelector('.operator-flow');
  assert.equal(doc.querySelector('[data-message-id="next"] .user-text').textContent,'queued');
  flow.open=true;flow.querySelector('summary').focus();
  let parses=0;
  const parse=w.marked.parse;w.marked={...w.marked,parse:(...args)=>{parses++;return parse(...args);}};
  blocks[1].text+=' beta';
  instance.patchBlock(turn,blocks[1],true);
  await new Promise(r=>setTimeout(r,0));
  assert.equal(parses,1);
  assert.equal(doc.querySelector('.blocks strong'),before);
  assert.equal(tail.querySelector('p').textContent,'alpha beta');
  assert.equal(tail.textContent,'alpha beta\n');
  assert.equal(flow.querySelector('summary'),doc.activeElement);
  blocks.push({id:'change',kind:'change',change:{path:'src/a',before:'foo',after:'bar'}});
  turn.status='done';turn.planReview={kind:'draft'};
  H.state.settings.features={turnReview:true,deliverySummary:true};
  instance.update(turn);
  await new Promise(r=>setTimeout(r,0));
  assert.ok(doc.querySelector('.turn-review-button'));
  assert.ok(doc.querySelector('.turn-delivery-receipt'));
  assert.ok(doc.querySelector('.plan-controls .primary'));
  assert.equal(flow.open,true);
  assert.equal(doc.querySelector('.blocks strong'),before);
});
/** Install before assistant decorations, as in the workbench script order. */
async function installed(t){
  const code=await client("import {installChat} from './chat-main.ts';installChat(window.H);");
  return browser(t,code);
}
test('public actions keep long history keyed, avoid scrolling readers, and preserve focus on turn replacement',async t=>{
  const w=await installed(t),H=w.H,doc=w.document,chat=doc.querySelector('#chat'),scroll=doc.querySelector('#chat-scroll');
  H.project=()=> 'project';H.composer.setText=text=>H.draft=text;
  chat.append(H.renderEmpty());
  chat.querySelector('.suggest-item').click();
  assert.match(H.draft,/目录结构/);
  chat.replaceChildren();
  const history=Array.from({length:205},(_,i)=>({id:'t'+i,conversationId:'c',status:'done',blocks:[],userText:'message '+i}));
  const turn={id:'live',conversationId:'c',status:'running',blocks:[{id:'text',kind:'text',text:'answer'}]};
  H.state.turns=[...history,turn];H.state.pinned=false;
  const nodes=H.state.turns.slice(-200).map(H.renderTurn);
  chat.append(...nodes);
  const live=nodes.at(-1),md=live.querySelector('.md');
  scroll.scrollTop=86;
  turn.blocks[0].text+=' changed';
  H.patchBlock(live,turn,turn.blocks[0],{streaming:true});
  assert.equal(md.querySelector('p').textContent,'answer changed');
  assert.equal(scroll.scrollTop,86);
  const summary=live.querySelector('.operator-flow summary');
  summary.parentElement.open=true;summary.focus();
  turn.blocks.push({id:'tool',kind:'tool',name:'read',args:{path:'file'},status:'done'});
  turn.status='done';
  live.replaceWith(H.renderTurn(turn));
  await Promise.resolve();
  assert.equal(chat.querySelector('[data-turn-id="live"]'),live);
  assert.equal(live.querySelector('.md'),md);
  assert.equal(doc.activeElement,summary);
  assert.ok(live.querySelector('.turn-process .tool-head'));
  summary.blur();
  await new Promise(resolve=>setTimeout(resolve,0));
  assert.ok(live.classList.contains('answer-only'));
  assert.equal(summary.parentElement.open,false);
  assert.equal(scroll.scrollTop,86);
  chat.replaceChildren(...H.state.turns.map(H.renderTurn));
  assert.equal(chat.children.length,206);
  assert.equal(chat.children[6],nodes[0]);
  assert.equal(chat.lastElementChild,live);
  assert.equal(H.renderTurn({...turn,conversationId:'different'})===live,false);
  chat.replaceChildren();
  await new Promise(r=>setTimeout(r,0));
  assert.notEqual(H.renderTurn(turn),live);
});
test('workbench panel fragments, question pending state, and delivery switches keep the original DOM contracts',async t=>{
  const w=await installed(t),H=w.H,doc=w.document,chat=doc.querySelector('#chat');
  H.state.settings.features.clarifyButtons=true;
  H.questionAnswerPending=()=>false;
  let answered=0;
  H.actions.answerQuestion=()=>answered++;
  const turn={id:'t',conversationId:'c',status:'running',blocks:[]};
  H.state.turns=[turn];
  const el=H.renderTurn(turn);chat.append(el);
  const q={id:'q',kind:'question',questionId:'qid',choices:['option']};
  turn.blocks.push(q);
  H.patchBlock(el,turn,q);
  const choice=el.querySelector('.question-choice');
  choice.focus();
  H.patchQuestionPending(el,'q',true);
  assert.equal(choice.getAttribute('aria-disabled'),'true');
  choice.click();assert.equal(answered,0);
  H.patchQuestionPending(el,'q',false);
  choice.click();assert.equal(answered,1);
  assert.equal(doc.activeElement,choice);
  turn.status='done';turn.verification={state:'passed',checks:[{command:'test',exitCode:0}]};
  H.patchFooter(el,turn);
  const details=el.querySelector('.verification-evidence');
  details.open=true;details.querySelector('summary').focus();
  H.state.settings.features.deliverySummary=true;
  H.patchDeliverySettings(el,turn);
  assert.ok(el.querySelector('.turn-delivery-receipt').open);
  assert.equal(doc.activeElement,el.querySelector('.turn-delivery-receipt summary'));
  H.updateTodoDock([{status:'in_progress',text:'next'}]);
  const dock=doc.querySelector('#todo-dock');
  assert.equal(dock.hidden,false);
  H.updateTodoDock([]);
  assert.equal(dock.hidden,true);
  assert.equal(H.patchView({before:'a'}).className,'patch-wrap');
  assert.equal(H.pathLabel('a/b').title,'a/b');
  assert.equal(H.counts({previewState:'binary'}),null);
  assert.equal(H.agentModelFacts({status:'completed'},'p').length,2);
  const agent={kind:'subagent',id:'a',status:'running',childTurns:[]};
  H.state.settings.features.expertCards=true;
  const pane=H.renderBlock(agent,{conversationId:'c',agentPanel:true});
  doc.body.append(pane);
  assert.equal(H.patchExpertCard(pane,{...agent,status:'completed',summary:'done'},{conversationId:'c',agentPanel:true}),true);
  assert.match(pane.textContent,/已完成/);
});
test('real host decoration order and mutable events keep approval decisions, flow and tool status synchronized',async t=>{
  const w=await installed(t),H=w.H,doc=w.document,chat=doc.querySelector('#chat');
  w.eval(read(join(root,'workbench/assistant.js')));
  H.state.convs.set('c',{origin:'user'});
  const tool={id:'run',kind:'tool',name:'read',args:{path:'a'},status:'running',result:''};
  const turn={id:'one',conversationId:'c',status:'running',blocks:[tool]};
  H.state.turns=[turn];
  const el=H.renderTurn(turn);chat.append(el);
  const approval={id:'approval',kind:'approval',toolName:'read',approvalId:'id',decision:'pending',summary:'request'};
  turn.blocks.push(approval);H.patchBlock(el,turn,approval);
  approval.summary='updated';H.patchBlock(el,turn,approval);
  H.api.approval=async()=>{};
  el.querySelector('.approval-actions .primary').click();
  await new Promise(r=>setTimeout(r,0));
  assert.equal(approval.decision,'allow');
  assert.doesNotMatch(el.querySelector('.operator-flow summary').textContent,/待审批/);
  tool.status='error';tool.result='failed';
  el.replaceWith(H.renderTurn(turn));
  assert.ok(el.querySelector('.tool.st-error'));
  H.state.convs.set('c',{origin:'assistant:app'});
  turn.status='done';
  chat.replaceChildren(H.renderTurn(turn));
  chat.replaceChildren(H.renderTurn(turn));
  assert.equal(chat.querySelectorAll('.mem-line').length,1);
});
