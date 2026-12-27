import test from 'node:test';
import assert from 'node:assert/strict';
import {workbench} from './alignment-ui-fixture.mjs';

test('desktop dictation keeps core buttons reachable, cancels late text and commits at the caret',async t=>{
  const {page,input}=await workbench(t);
  await page.addInitScript(()=>{
    window.voiceStarts=0;
    window.harnessDesktop={voice:{
      listen(cb){window.voiceEvent=cb;return ()=>{};},
      async command(op){
        if(op==='begin')return {id:'r'+(++window.voiceStarts)};
        if(op==='view')return {settings:{clean:true,dictionary:'派森=Python'}};
        return {};
      },pcm(){throw Error('no capture in transcript fixture');}
    }};
  });
  await page.reload();
  const mic=page.locator('#voice-mic'),bar=page.locator('.composer-bar');
  await mic.waitFor();await page.locator('#conn.open').waitFor({state:'attached'});
  assert.equal(await page.evaluate(()=>window.voiceStarts),0);
  for(const width of [760,630,480,400,320,285,260,225]){
    await bar.evaluate((node,w)=>node.style.setProperty('width',w+'px','important'),width);
    await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    const result=await bar.evaluate(el=>{
      const items=[...el.querySelectorAll('button[data-action]')].filter(n=>!n.closest('[popover]')&&n.getClientRects().length);
      const boxes=items.map(b=>b.getBoundingClientRect());
      return {names:items.map(n=>n.dataset.action),left:items.filter(n=>n.closest('.bar-left')).map(n=>n.dataset.action),
        overflow:[el,...el.querySelectorAll('.bar-left,.bar-right')].some(n=>n.scrollWidth>n.clientWidth+1),
        compact:!!el.querySelector('#composer-tools [data-action=mention]'),
        collisions:boxes.some((b,i)=>b.height<30||b.height>34||i&&b.left<boxes[i-1].right-1)};
    });
    assert.deepEqual(result.left.slice(0,2),['attach','permission']);
    for(const id of ['think','draft','more','mention','slash'])if(result.names.includes(id))assert.ok(result.left.includes(id),id);
    for(const id of ['model','optimize','mic','send'])assert.ok(!result.left.includes(id),id);
    if(width===760)for(const id of ['model','optimize','mic','send','think','draft','more'])assert.ok(result.names.includes(id),id);
    for(const name of ['mic','send','more'])assert.ok(result.names.includes(name));
    assert.equal(result.compact,width<680);
    assert.equal(result.overflow||result.collisions,false,JSON.stringify({width,result}));
  }
  await bar.evaluate(node=>node.style.removeProperty('width'));
  await input.fill('前文\n后文');await input.evaluate(node=>node.setSelectionRange(3,3));
  const event=(id,type,text)=>page.evaluate(args=>window.voiceEvent(args),{id,type,text});
  await mic.click();await page.waitForFunction(()=>window.voiceStarts===1);
  await event('r1','partial','临时');await event('r1','partial','新假设');
  assert.equal(await input.inputValue(),'前文\n后文');
  assert.equal(await page.locator('.voice-partial').innerText(),'新假设');
  await event('r1','final','呃，使用派森。。');
  assert.equal(await input.inputValue(),'前文\n使用 Python。后文');
  assert.equal(await input.evaluate(n=>n.selectionStart),'前文\n使用 Python。'.length);
  await event('r1','partial','应取消');await page.keyboard.press('Escape');await event('r1','final','迟到');
  assert.equal(await page.locator('.voice-partial').count(),0);
  assert.equal(await input.inputValue(),'前文\n使用 Python。后文');
  await input.press('Control+z');assert.equal(await input.inputValue(),'前文\n后文');
  await input.dispatchEvent('compositionstart');await input.press('Alt+v');
  assert.equal(await page.evaluate(()=>window.voiceStarts),1);
  await input.dispatchEvent('compositionend');
  await page.locator('#mode-switch [data-mode=assistant]').click();
  await page.locator('#bot-dock [data-action=bot-access]').waitFor();
  assert.equal(await input.inputValue(),'前文\n后文');
  await page.locator('#bot-expand').click();
  await page.locator('[data-action=bot-access]').first().waitFor();
  assert.equal(await page.locator('#chip-permission').isVisible(),false);
  assert.equal(await mic.isVisible(),true);
  await page.locator('#btn-composer-tools').click();
  assert.doesNotMatch(await page.locator('#composer-tools').innerText(),/子代理|选择项目|会话授权|权限设置/);
});
