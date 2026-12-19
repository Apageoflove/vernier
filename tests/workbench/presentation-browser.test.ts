// Run geometry checks against the current compiled workbench with an isolated local Chromium profile.
import test from 'node:test';
import assert from 'node:assert/strict';
const {workbench,modelId}=await import(new URL('./alignment-ui-fixture.mjs',import.meta.url).href);

test('the settings switch preserves a pending draft, then restores both views without exposing session keys',async t=>{
  const {page,input}=await workbench(t);
  await input.fill('保留当前草稿');
  await page.locator('#btn-settings').click();
  const fallback=page.getByRole('button',{name:'切换到经典视图'});
  await fallback.click();
  await page.getByRole('status').filter({hasText:'草稿'}).first().waitFor();
  assert.equal(await input.inputValue(),'保留当前草稿');
  await page.keyboard.press('Escape');
  await input.fill('');
  for(const legacy of [true,false]){
    await page.locator('#btn-settings').click();
    await page.evaluate(()=>{window.confirm=()=>true;});
    await page.getByRole('button',{name:legacy?'切换到经典视图':'切换到新版视图'}).click();
    await page.waitForURL(legacy?'**/?view=legacy':'**/');
    await page.locator('#conn.open').waitFor({state:'attached'});
    assert.equal(await page.locator('html[data-presentation]').count(),legacy?0:1);
    assert.equal(new URL(page.url()).hash,'');
  }
});

/** A compact rail remains a sidebar. The same working desktop badge stays inside its footer. */
test('compact review keeps the complete build fingerprint clickable at the bottom left',async t=>{
  const {page}=await workbench(t);
  await page.setViewportSize({width:866,height:760});
  await page.locator('html[data-presentation=v1]').waitFor();
  await page.locator('#build-fingerprint').evaluate((badge:HTMLButtonElement)=>{
    badge.hidden=false; badge.textContent='0123abcd';
    badge.onclick=()=>{badge.dataset.clicked='yes';};
  });
  await page.locator('#btn-toggle-right').click();
  await page.locator('#app.rail').waitFor();
  const badge=page.locator('#build-fingerprint');
  const check=await badge.evaluate((button:HTMLButtonElement)=>{
    const foot=button.closest('.sidebar-foot')?.getBoundingClientRect(),r=button.getBoundingClientRect();
    return {foot:!!foot&&foot.left<=r.left&&foot.right>=r.right&&foot.top<=r.top&&foot.bottom>=r.bottom,
      overflow:button.scrollWidth>button.clientWidth+1, text:button.textContent};
  });
  assert.deepEqual(check,{foot:true,overflow:false,text:'0123abcd'});
  await badge.click();
  assert.equal(await badge.getAttribute('data-clicked'),'yes');
  await page.locator('#btn-close-right').click();
  await page.locator('.sidebar-foot #build-fingerprint').waitFor();
  assert.equal(await badge.getAttribute('data-clicked'),'yes');
});

test('current toolbar has one row, named controls, no overflow and a usable compact review',async t=>{
  const {page,input}=await workbench(t);
  await input.fill('保留草稿');
  await page.locator('html[data-presentation=v1]').waitFor();
  for(const width of [1280,1024,866,720,390,320]) {
    await page.setViewportSize({width,height:760});
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    const metrics=await page.locator('.composer-bar').evaluate((bar:HTMLElement)=>{
      const controls=Array.from(bar.querySelectorAll<HTMLButtonElement>('button'))
        .filter(el=>!el.closest('[popover]')&&el.getClientRects().length);
      const faults=controls.filter(el=>{
        const r=el.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;
        return !el.title||!el.getAttribute('aria-label')||r.width<32||r.height<32||
          !el.contains(document.elementFromPoint(x,y))||Math.abs(y-bar.getBoundingClientRect().bottom+16)>2;
      });
      // Model and effort are the two named exceptions to the icon-only rule.
      // Both must remain visible outside More, including at the minimum viewport.
      const routes=controls.filter(el=>['chip-model','thinking-menu'].includes(el.id));
      const labels=routes.map(el=>{
        const label=el.querySelector<HTMLElement>('.route-label');
        return {id:el.id, text:label?.innerText.trim(), width:label?.getBoundingClientRect().width??0,
          visible:!!label?.checkVisibility({opacityProperty:true,visibilityProperty:true})};
      });
      // Exclude only the two labels. Stray captions anywhere on the bar still fail.
      const text=routes.reduce((value,button)=>value.replace(button.querySelector<HTMLElement>('.route-label')?.innerText||'',''),bar.innerText);
      return {faults:faults.map(el=>el.id),height:bar.offsetHeight,labels,text,
        overflow:[bar,...bar.querySelectorAll('.bar-left,.bar-right')].map(el=>el.scrollWidth-el.clientWidth)};
    });
    assert.deepEqual(metrics.labels.map((label:{id:string})=>label.id),['thinking-menu','chip-model']);
    assert.deepEqual(metrics.labels.map((label:{text:string})=>label.text),['无思考',modelId.split('/').at(-1)]);
    assert.ok(metrics.labels.every((label:{text:string;width:number;visible:boolean})=>label.visible&&label.text&&label.width>=8),JSON.stringify({width,...metrics}));
    assert.ok(metrics.height<=44&&!/\p{Script=Han}/u.test(metrics.text)&&!metrics.faults.length&&metrics.overflow.every((v:number)=>v<=1),JSON.stringify({width,...metrics}));
    await page.locator('#btn-toggle-right').click();
    await page.locator('#panel').waitFor();
    const panel=await page.locator('#panel').boundingBox();
    const editor=await page.locator('#composer').boundingBox();
    assert.ok(panel.x>=editor.x+editor.width-1||panel.y+panel.height<=editor.y,JSON.stringify({width,panel,editor}));
    await page.locator('#btn-close-right').click();
    assert.equal(await input.inputValue(),'保留草稿');
  }
});
test('resizing at bottom remains pinned and scrolling up reserves a clear jump target',async t=>{
  const turns=Array.from({length:12},(_,i)=>({id:'t'+i,conversationId:'alpha',status:'done',
    userText:'记录 '+i,attachments:[],blocks:[{id:'b'+i,kind:'text',text:'对话记录。'.repeat(60)}]}));
  const {page}=await workbench(t,{turns});
  const scroll=page.locator('#chat-scroll');
  await scroll.evaluate((el:HTMLElement)=>{el.scrollTop=el.scrollHeight;});
  await page.locator('#btn-toggle-right').click();
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert.ok(await scroll.evaluate((el:HTMLElement)=>el.scrollHeight-el.scrollTop-el.clientHeight<=1));
  await scroll.evaluate((el:HTMLElement)=>{el.scrollTop=0;});
  await page.locator('#to-bottom').waitFor();
  const b=await page.locator('#to-bottom').boundingBox(),c=await page.locator('#composer').boundingBox(),s=await scroll.boundingBox();
  assert.ok(s.y+s.height<=b.y&&Math.abs(c.y-b.y-b.height-12)<1,JSON.stringify({b,c,s}));
});

test('the four welcome actions keep legible glyphs and stay clear of the editor with review open',async t=>{
  const {page}=await workbench(t);
  await page.setViewportSize({width:880,height:780});
  await page.locator('#btn-toggle-right').click();
  await page.locator('#app.rail').waitFor();
  await page.locator('#chat .suggest-item').last().waitFor();
  const layout=await page.evaluate(()=>{
    const glyphs=Array.from(document.querySelectorAll<SVGElement>('.suggest-item>.ic'));
    const bottom=document.querySelector('#composer')!.getBoundingClientRect().top;
    return glyphs.map(icon=>{
      const style=getComputedStyle(icon);
      return {width:icon.getBoundingClientRect().width-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight),
        clearance:bottom-icon.parentElement!.getBoundingClientRect().bottom};
    });
  });
  assert.equal(layout.length,4);
  assert.ok(layout.every((row:{width:number;clearance:number})=>row.width>=16&&row.clearance>=1),JSON.stringify(layout));
});
