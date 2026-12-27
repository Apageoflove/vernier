import test from 'node:test';
import assert from 'node:assert/strict';
import { workbench } from './alignment-ui-fixture.mjs';

// Read the painted theme, including color-mix() and transparent label backgrounds.
async function contrast(locator, pseudo = null) {
  const sample = await locator.evaluate((el, pseudo) => {
    const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    const rgba = color => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      return [...ctx.getImageData(0, 0, 1, 1).data];
    };
    const blend = ([r,g,b,a], under) => [r,g,b].map((c,i) => (c*a + under[i]*(255-a))/255);
    const layers = [];
    for (let node = el; node; node = node.parentElement) layers.push(rgba(getComputedStyle(node).backgroundColor));
    const bg = layers.reduceRight((base, layer) => blend(layer, base), [255,255,255]);
    const fg = blend(rgba(getComputedStyle(el, pseudo).color), bg);
    function lum(rgb) {
      const [r,g,b] = rgb.map(x => x/255).map(x => x <= .04045 ? x/12.92 : ((x+.055)/1.055)**2.4);
      return .2126*r + .7152*g + .0722*b;
    }
    const a = lum(fg), b = lum(bg);
    return {fg, bg, ratio: (Math.max(a,b)+.05)/(Math.min(a,b)+.05), opaque: layers[0][3] === 255};
  }, pseudo);
  assert.ok(sample.ratio >= 4.5, locator + ' ' + JSON.stringify(sample));
  return sample;
}

test('optimizer and native dropdowns stay legible in light, dark and live system themes', async t => {
  const {page, input, requests} = await workbench(t);
  await page.emulateMedia({colorScheme:'dark', reducedMotion:'reduce'});
  await page.evaluate(() => {
    H.state.models = Array.from({length:24}, (_,i) => ({id:'provider/model-' + i, label:'备选 ' + i}));
    H.state.settings.theme = 'system';
    H.applyAppearance();
    const native = document.createElement('select');
    native.dataset.native = 'true';
    native.id = 'retained-select';
    native.innerHTML = '<optgroup label="组"><option>普通</option><option disabled>不可用</option></optgroup>';
    document.body.append(native);
  });
  await page.evaluate(() => {
    H.state.models.push({id:'custom/' + 'speech-language-model-'.repeat(5) + 'unique', label:'长名称模型'});
  });
  await input.fill('检查下拉菜单');
  await page.locator('#btn-prompt-optimize').click();
  const dialog = page.locator('dialog[open]');
  const trigger = dialog.locator('.h-select-btn[aria-label="优化模型"]');
  await trigger.click();
  const menu = dialog.locator('.h-select-list');
  const search = menu.getByRole('combobox', {name:'搜索选项'});
  for (const [theme,scheme] of [['system','dark'],['system','light'],['dark','light'],['light','dark']]) {
    await page.emulateMedia({colorScheme:scheme, reducedMotion:'reduce'});
    if (theme !== 'system') await page.evaluate(theme => {H.state.settings.theme = theme; H.applyAppearance();},theme);
    const expected = theme === 'system' ? scheme : theme;
    await page.waitForFunction(expected => document.documentElement.dataset.theme === expected, expected);
    await menu.waitFor();
    assert.equal(await menu.evaluate(el => getComputedStyle(el).colorScheme), expected);
    assert.equal((await contrast(menu.locator('.hs-option').nth(2))).bg[0] < 128, expected === 'dark');
    await contrast(menu.locator('[data-active]'));
    await contrast(menu.locator('.hs-search input'), '::placeholder');
    await contrast(dialog.locator('#prompt-feedback'), '::placeholder');
    await contrast(dialog.locator('#prompt-optimize-original'));
    for (const item of ['optgroup','option:first-child','option:disabled'])
      assert.ok((await contrast(page.locator('#retained-select '+item))).opaque);
  }
  await search.fill('model-23');
  await contrast(menu.locator('mark'));
  await search.press('Enter');
  assert.equal(await dialog.locator('#prompt-optimize-model').inputValue(),'provider/model-23');
  assert.equal(await dialog.locator('#prompt-optimize-generate').isEnabled(), true);
  await trigger.click();
  await search.press('Escape');
  assert.ok(await dialog.isVisible());
  assert.equal(await menu.count(),0);
  // The expanded row must be reachable even when the dialog itself scrolls.
  await page.setViewportSize({width:520, height:570});
  await trigger.click();
  await search.fill('unique');
  const option = menu.getByRole('option');
  await option.scrollIntoViewIfNeeded();
  assert.ok(await option.evaluate(el => {
    const {x,y,width,height} = el.getBoundingClientRect();
    const label = el.querySelector('.hs-olabel');
    return x >= 0 && x+width <= innerWidth && y >= 0 && y+height <= innerHeight &&
      label.scrollWidth <= label.clientWidth+1 && el.contains(document.elementFromPoint(x+width/2,y+height/2));
  }));
  await option.click();
  assert.match(await dialog.locator('#prompt-optimize-model').inputValue(), /unique$/);
  await page.emulateMedia({ forcedColors: 'active', reducedMotion:'reduce' });
  await trigger.click();
  await search.fill('找不到的选项');
  await contrast(menu.locator('.hs-empty'));
  await search.press('Escape');
  await dialog.locator('#prompt-optimize-cancel').click();
  assert.equal(await input.inputValue(),'检查下拉菜单');
  assert.ok(!requests.some(r => r.path.includes('prompt-optimize')));
});

const endpoint = '/api/chat/prompt-optimize';

test('a blocked rewrite can be reviewed locally without rebilling, auto-send or losing user requirements', async t => {
  const original='项目可以怎样优化？你只给我指导。';
  const extra='我还没想好。不要替我完成，参考 examples/project.md。';
  const basis=original+' '+extra;
  const {page,input,requests,sends}=await workbench(t,{respond:({path,body})=>{
    if(path===endpoint)return {modelId:body.modelId, text:null, reason:'否定条件已变化', maxTokens:2048,
      usage:{input:233,output:1776,cacheRead:0,cacheWrite:0,totalTokens:2009}};
    if(path===endpoint+'/validate')return {reason:body.proposal===basis?null:'否定条件已变化'};
  }});
  await input.fill(original);
  await page.locator('#btn-prompt-optimize').click();
  const d=page.locator('dialog[open]');
  await d.locator('#prompt-feedback').fill(extra);
  await d.getByRole('button',{name:'更简洁'}).click();
  await d.locator('.h-select-btn').click();
  await d.getByRole('option').last().click();
  await contrast(d.locator('#prompt-optimize-generate'));
  await d.locator('#prompt-optimize-generate').click();
  await d.locator('#prompt-local-edit').waitFor();
  await contrast(d.locator('#prompt-optimize-status'));
  const calls=()=>requests.filter(r=>r.path.startsWith(endpoint));
  assert.equal(calls().length,1);
  assert.equal(calls()[0].body.text,basis);
  assert.equal(calls()[0].body.context,'润色方向 · 更简洁');
  assert.equal(await input.inputValue(),original);
  assert.match(await d.locator('#prompt-optimize-usage').innerText(),/2009 tokens/);
  await d.locator('#prompt-local-edit').click();
  const edit=d.locator('#prompt-optimize-edit');
  assert.equal(await edit.inputValue(),basis);
  assert.equal(calls().length,1);
  await edit.fill(basis.replace('不要',''));
  await d.locator('#prompt-optimize-apply').click();
  await d.getByText(/复核不调用模型/).waitFor();
  assert.equal(await input.inputValue(),original);
  await edit.fill(basis);
  await d.locator('#prompt-optimize-apply').click();
  await d.waitFor({state:'detached'});
  assert.equal(await input.inputValue(),basis);
  assert.deepEqual(calls().map(r=>r.path),[endpoint,endpoint+'/validate',endpoint+'/validate']);
  assert.equal(calls()[2].body.text,basis);
  await page.locator('#btn-undo-prompt-optimize').click();
  assert.equal(await input.inputValue(),original);
  assert.deepEqual(sends(),[]);
});

test('revisiting an edited version cannot turn it into a validated suggestion',async t=>{
  let billable=0;
  const {page,input,sends}=await workbench(t,{respond:({path,body})=>{
    if(path===endpoint)return {modelId:body.modelId,text:'建议 '+(++billable)+'。不要发布。',reason:null};
    if(path===endpoint+'/validate')return {reason:'否定条件已变化'};
  }});
  await input.fill('润色。不要发布。');
  await page.locator('#btn-prompt-optimize').click();
  const d=page.locator('dialog[open]');
  await d.locator('.h-select-btn').click();
  await d.getByRole('option').last().click();
  await d.locator('#prompt-optimize-generate').click();
  await d.locator('#prompt-optimize-edit').fill('发布。');
  await d.locator('#prompt-refine').click();
  assert.equal(billable,1);
  await d.locator('#prompt-optimize-generate').click();
  await d.getByRole('button',{name:'第 1 版'}).click();
  assert.equal(await d.locator('#prompt-optimize-edit').inputValue(),'发布。');
  await d.locator('#prompt-optimize-apply').click();
  await d.getByText(/复核不调用模型/).waitFor();
  assert.equal(billable,2);
  assert.equal(await input.inputValue(),'润色。不要发布。');
  assert.deepEqual(sends(),[]);
});
