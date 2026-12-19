// Exercise the shipped question controls in Chromium without submitting a real request.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {messagePage} from './next-message-fixture.mjs';
const source=file=>readFileSync(new URL('../../workbench/'+file,import.meta.url),'utf8');

/** Use the actual renderer and instrument composer calls, focus and outbound requests. */
async function questions(t,patches=[{}]){
  const page=await messagePage(t);
  await page.evaluate(patches=>{
    const H=window.H,calls=window.calls=[];
    H.state.currentId='conv-1';
    H.state.turns=[];
    H.composer={setText:text=>calls.push(['setText',text]),focus:()=>calls.push(['focus'])};
    H.toast=(text,kind)=>calls.push(['toast',text,kind]);
    window.fetch=async()=>{calls.push(['unexpected request']);return Response.error();};
    for(const patch of patches){
      const block={kind:'question',id:'question:q-1',questionId:'q-1',question:'用哪个分支？',choices:['main','dev'],...patch};
      document.querySelector('#chat').append(H.renderBlock(block,{running:true,turnId:'turn',conversationId:'conv-1'}));
    }
  },patches);
  return {page,cards:page.locator('#chat > .blk')};
}

test('D-C2-01 an open question is a pending card with the question and one button per choice, never 未知内容',async t=>{
  const {cards}=await questions(t);
  assert.equal(await cards.count(),1,'a question block renders');
  assert.ok(await cards.evaluate(el=>el.matches('.question.pending')));
  assert.match(await cards.textContent(),/用哪个分支？/);
  assert.doesNotMatch(await cards.textContent(),/未知内容/);
  assert.deepEqual(await cards.locator('button').allTextContents(),['main','dev'],'one button per choice, in order');
});
test('D-C2-02 clicking a choice puts it in the composer and focuses it; the card itself sends nothing',async t=>{
  const {page,cards}=await questions(t);
  await cards.getByRole('button',{name:'dev',exact:true}).click();
  assert.deepEqual(await page.evaluate(()=>window.calls),[['setText','dev'],['focus']]);
});
test('D-C2-03 a free-text question (no choices) has no buttons and says the answer is typed',async t=>{
  const {cards}=await questions(t,[{choices:undefined}]);
  assert.ok(await cards.evaluate(el=>el.matches('.pending')));
  assert.equal(await cards.locator('button').count(),0);
  assert.match(await cards.textContent(),/输入|回答/u);
});
test('D-C2-04 an answered question shows the answer and is no longer pending; a cancelled one says so',async t=>{
  const {cards}=await questions(t,[{answer:'dev'},{answer:null,cancelled:true}]);
  assert.equal(await cards.count(),2);
  const answered=cards.nth(0),cancelled=cards.nth(1);
  assert.equal(await answered.evaluate(el=>el.matches('.pending')),false);
  assert.equal(await answered.locator('.question-answer').textContent(),'dev');
  assert.equal(await answered.locator('button').count(),0);
  assert.equal(await cancelled.evaluate(el=>el.matches('.pending')),false);
  assert.match(await cancelled.textContent(),/取消/u);
  assert.doesNotMatch(await cancelled.textContent(),/用户回答/);
  assert.equal(await cancelled.locator('.question-answer').count(),0);
});

test('D-C2-05 H.running() counts awaiting-answer as busy, and the sidebar names the state', () => {
  // app.js wires the whole document on load, including unrelated services; the predicate is one expression
  // and is pinned by source, the same way limits.test.ts pins call sites.
  const app = source('app.js');
  const running = /H\.running\s*=\s*\(\)\s*=>\s*\{[\s\S]*?\n\s*\};/u.exec(app)?.[0] ?? '';
  assert.ok(running, 'app.js defines H.running');
  assert.match(running, /'awaiting-answer'/u, 'H.running() must treat awaiting-answer as busy');
  assert.match(running, /'awaiting-approval'/u, 'and still awaiting-approval');

  const sidebar = source('sidebar.js');
  assert.match(sidebar, /'awaiting-answer'\s*:\s*'等待回答'/u, 'sidebar STATUS names awaiting-answer');
  assert.match(sidebar, /\['running',\s*'awaiting-approval',\s*'awaiting-answer'\]/u, 'group status markers count awaiting-answer');
});
