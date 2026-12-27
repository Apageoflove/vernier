// Compile the current Svelte views and exercise them inside the workbench's actual confirmation shell.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test,type TestContext} from 'node:test';
import {browser,bundle} from './next-retrieve-fixture.mjs';
import type {TurnViews} from '../../presentation/turn-types.ts';

/** The workbench dialog is the real consumer of each detached body, including cancellation. */
async function fixture(t:TestContext){
  const environment=browser(t);
  const w=environment.w as Window & typeof globalThis & {leak?:boolean};
  const d:Document=environment.d;
  const host={};
  Object.assign(w,{H:host});
  for(const name of ['vendor/marked.umd.js','vendor/purify.min.js','ui.js']){
    w.eval(readFileSync(new URL('../../workbench/'+name,import.meta.url),'utf8'));
  }
  w.eval(await bundle("import {installTurnViews} from './turn-main.ts';installTurnViews(window.H);"));
  const H=host as {turnViews:TurnViews;confirm(options:{body:HTMLElement;title:string;ok:string}):Promise<boolean>};
  const views=H.turnViews;
  const show=(body:HTMLElement)=>H.confirm({body,title:'确认操作',ok:'确定'});
  const clickOk=()=>d.querySelector<HTMLButtonElement>('.modal-actions button:last-child')!.click();
  const cancel=()=>d.querySelector('dialog')!.dispatchEvent(new w.Event('cancel',{cancelable:true}));
  return {w,d,views,show,clickOk,cancel};
}

test('rewind keeps the verified preview literal, complete, and separate from dialog choices',async t=>{
  const {d,views,show,clickOk,cancel}=await fixture(t);
  const preview={files:[{via:'shell',path:'a<b>'},{via:'write',path:'tmp/b'}],
    omissions:[{reason:'未记录'},{reason:'只读',path:'tmp/c',blocking:true}],conflicts:['<img onerror=x>'],
    pending:{checkpoint:'<old>'}};
  const original=structuredClone(preview);
  const undo=views.rewind(preview);
  const done=show(undo.body);
  assert.ok(d.querySelector('dialog > div.modal-body')===undo.body);
  assert.deepEqual([...undo.body.querySelectorAll('details[open] > summary')].map(x=>x.textContent),
    ['已记录 2 项文件快照','缺失的快照','以下冲突会阻止整次文件还原']);
  assert.deepEqual([...undo.body.querySelectorAll('li')].map(x=>x.textContent),
    ['命令 · a<b>','文件工具 · tmp/b','未记录','tmp/c · 只读','<img onerror=x>']);
  assert.equal(undo.body.querySelector('[role=status]')?.textContent,'检查点 <old> 正在等待恢复。');
  assert.match(undo.body.textContent??'',/外部副作用需单独核对/);
  assert.equal(undo.body.querySelector('img,old,input'),null);
  cancel();assert.equal(await done,false);await undo.dispose();
  assert.equal(d.querySelector('dialog'),null);

  const choice=views.rewind(preview,{following:3,hasFiles:true});
  const accepted=show(choice.body);
  assert.equal(choice.body.firstElementChild?.textContent,'操作涉及当前轮及后续 3 轮。');
  const revert=choice.body.querySelector<HTMLInputElement>('label > input[type=checkbox]')!;
  assert.equal(revert.checked,true);
  revert.click();clickOk();
  assert.equal(await accepted,true);
  assert.equal(choice.view.revertFiles(),false);
  await choice.dispose();
  const empty=views.rewind({files:[],omissions:[],conflicts:[]},{following:0,hasFiles:false});
  assert.equal(empty.body.querySelectorAll('details').length,1);
  assert.equal(empty.body.querySelector('input'),null);
  assert.equal(empty.view.revertFiles(),false);
  await empty.dispose();
  assert.deepEqual(preview,original);
});

test('relay discloses only successors and quantities, and fallback selection excludes the originating model',async t=>{
  const {views,show,cancel,clickOk,d}=await fixture(t);
  const info={modelId:'a',successors:['b','stale'],ids:['a','b','unrelated'],total:4,images:2,risky:true,pinned:true};
  const locked=views.relay(info);
  const closed=show(locked.body);
  assert.equal(locked.body.querySelector('select,button,input'),null);
  assert.deepEqual([...locked.body.querySelectorAll('ol.modal-list[aria-label="个人接力顺序"] li')].map(el=>el.textContent),
    ['b · 待宿主核验','stale · 当前目录不可用']);
  const text=locked.body.textContent??'';
  assert.match(text,/本轮模型：a.*发送范围.*附件 4 份（图片 2 张）.*高风险.*图片发送前.*只能用原模型/);
  assert.doesNotMatch(text,/unrelated/);
  clickOk();assert.equal(await closed,true);await locked.dispose();
  const end=views.relay({...info,modelId:null,successors:[],images:0,risky:false,pinned:false});
  assert.match(end.body.textContent??'',/未确认.*没有指定后继.*预算授权，换模已锁定/);
  assert.doesNotMatch(end.body.textContent??'',/高风险|图片发送前/);
  await end.dispose();

  const fallback=views.fallback(info.ids,'a','unrelated');
  const selected=show(fallback.body);
  assert.ok(d.querySelector('dialog > select[aria-label="备用模型"]')===fallback.body);
  const select=fallback.body as HTMLSelectElement;
  assert.deepEqual([...select.options].map(o=>o.value),['b','unrelated']);
  assert.equal(select.value,'unrelated');
  select.value='b';clickOk();assert.equal(await selected,true);
  assert.equal(fallback.view.selected(),'b');
  await fallback.dispose();
  const defaults=views.fallback(info.ids,'a','a');
  assert.equal(defaults.view.selected(),'b');
  const cancelled=show(defaults.body);
  cancel();assert.equal(await cancelled,false);await defaults.dispose();
  const empty=views.fallback(['a'],'a',undefined);
  assert.equal(empty.view.selected(),'');
  await empty.dispose();
});

test('ledger preserves sanitized Markdown, read-only coverage, evidence, sources and exact edits',async t=>{
  const {w,d,views,show,cancel}=await fixture(t);
  const long='**首项** '+ '原始约束。'.repeat(60)+'\n\n尾部内容\n<img src=x onerror="window.leak=true">';
  const base={text:long,evidence:'旧证据',turnId:'t',sourceMessageId:'t',revision:3,status:'done' as const};
  const states=['accepted','outdated','pending','unverified'] as const;
  const items=[
    {...base,id:'a',specEvidence:states.map((acceptanceState,i)=>({taskId:'T'+i,acceptanceState,runId:i?'run':''}))},
    {...base,id:'b',sourceMessageId:'follow',text:'追加内容',status:'blocked' as const},
    {...base,id:'c',turnId:null,sourceMessageId:null,text:'手写需求',evidence:''},
    {...base,id:'d',kind:'paragraph-coverage' as const,quote:'<原稿>',evidence:'',status:'open' as const},
    {...base,id:'e',kind:'paragraph-coverage' as const,quote:'已核对'}
  ];
  const original=structuredClone(items);
  const writes:unknown[]=[],sources:string[]=[];
  const ledger=views.ledger(items,(method,data,button)=>{
    assert.ok(button instanceof w.HTMLButtonElement);
    writes.push([method,structuredClone(data),button.textContent]);
  },id=>sources.push(id));
  const done=show(ledger.body);
  assert.ok(d.querySelector('dialog > .modal-body.requirements-list')===ledger.body);
  const cards=ledger.body.querySelectorAll<HTMLElement>('article.requirement-card');
  assert.equal(cards.length,5);
  const first=cards[0];
  assert.equal(first.querySelector('header.requirement-meta > span')?.textContent,'已完成');
  assert.equal(first.querySelector(':scope > .requirement-content.md strong')?.textContent,'首项');
  assert.match(first.querySelector('.requirement-content')?.textContent??'',/尾部内容/);
  assert.equal(ledger.body.querySelector('script,[onerror]'),null);
  assert.equal(w.leak,undefined);
  assert.deepEqual([...first.querySelectorAll('.requirement-evidence')].map(el=>el.textContent),[
    '旧证据','需求 v3 · 任务 T0 · 已验收 · 暂无运行记录','需求 v3 · 任务 T1 · 已过期 · run',
    '需求 v3 · 任务 T2 · 待检查 · run','需求 v3 · 任务 T3 · 未核验 · run'
  ]);
  const links=ledger.body.querySelectorAll<HTMLButtonElement>('header .link-btn[title="定位原始消息"]');
  assert.deepEqual([...links].map(b=>b.textContent),['首条消息','追加消息']);
  links.forEach(b=>b.click());assert.deepEqual(sources,['t','t']);
  assert.equal(cards[2].querySelector('header span:last-child')?.textContent,'手动添加');
  assert.equal(cards[2].querySelector('.requirement-evidence'),null);
  assert.equal(cards[3].querySelector('strong')?.title,'<原稿>');
  assert.match(cards[3].textContent??'',/段号覆盖 · 未完成.*正在核对原稿段号/);
  assert.match(cards[4].textContent??'',/段号覆盖 · 段号已齐.*旧证据/);
  for(const row of [cards[3],cards[4]])assert.equal(row.querySelector('form,button,details'),null);

  const edit=first.querySelector<HTMLDetailsElement>('details.requirement-edit')!;
  assert.equal(edit.open,false);
  edit.querySelector('summary')!.click();assert.equal(edit.open,true);
  const form=edit.querySelector<HTMLFormElement>('form.requirement-form')!;
  const text=form.querySelector<HTMLTextAreaElement>('[aria-label="需求文本"]')!;
  const evidence=form.querySelector<HTMLTextAreaElement>('[aria-label="证据"]')!;
  const status=form.querySelector<HTMLSelectElement>('[aria-label="需求状态"]')!;
  const save=form.querySelector<HTMLButtonElement>('button[type=submit]')!;
  assert.equal(text.required,true);assert.equal(text.rows,3);assert.equal(text.value,long);
  assert.equal(evidence.value,'旧证据');assert.equal(evidence.rows,2);
  assert.equal(status.value,'done');
  assert.deepEqual([...status.options].map(x=>[x.value,x.text]),[
    ['open','待完成'],['in_progress','进行中'],['done','已完成'],['blocked','阻塞'],['dropped-by-user','已取消']
  ]);
  text.value='   ';save.click();assert.equal(writes.length,0);
  text.value=' '+long+' ';status.value='blocked';evidence.value='  阻塞说明 ';save.click();
  text.value='  新的内容\n  ';save.click();
  const add=ledger.body.querySelector<HTMLInputElement>('form.requirement-add input[aria-label="添加需求"]')!;
  assert.equal(add.required,true);
  const submit=add.form!.querySelector('button')!;
  add.value='  ';submit.click();assert.equal(writes.length,2);
  add.value='  手动保留空格  ';submit.click();
  assert.deepEqual(writes,[
    ['PATCH',{id:'a',status:'blocked',evidence:'  阻塞说明 '},'保存'],
    ['PATCH',{id:'a',text:'  新的内容\n  ',status:'open',evidence:''},'保存'],
    ['POST',{text:'  手动保留空格  '},'添加']
  ]);
  assert.deepEqual(items,original);
  cancel();assert.equal(await done,false);await ledger.dispose();
  const blank=views.ledger([],()=>{},()=>{});
  assert.equal(blank.body.querySelectorAll('article').length,0);
  assert.ok(blank.body.querySelector('form.requirement-add'));
  await blank.dispose();
});
