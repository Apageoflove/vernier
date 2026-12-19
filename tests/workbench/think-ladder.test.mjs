// Phase D tests the real capability registry and rendered Svelte controls in isolated Chromium.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ladderFor} from '../../presentation/composer-media.ts';
import {composerPage} from './next-composer-fixture.mjs';

test('D-T06 ladderFor: a model advertising the full gateway ladder gets every rung, off first', () => {
  const ladder = ladderFor({ supportedReasoningLevels: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] });
  assert.deepEqual(ladder, ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
});

test('the host capability registry takes precedence when a route cannot disable reasoning', () => {
  assert.deepEqual(ladderFor({ supportedReasoningLevels: ['low', 'high', 'max'],
    reasoningSpec: { supported: ['high', 'max'], defaultLevel: 'high' } }), ['high', 'max']);
});

test('D-T07 ladderFor: none folds into off, default is dropped, duplicates and case are normalised', () => {
  const ladder = ladderFor({ supportedReasoningLevels: ['none', 'default', 'High', 'high', 'LOW', 'off'] });
  assert.deepEqual(ladder, ['off', 'high', 'low'], 'none/off collapse to the leading off, default is not a rung, case folds, duplicates go');
});

test('D-T08 ladderFor: a model reporting nothing (or junk) keeps the four rungs', () => {
  const THINK_LEVELS=ladderFor();
  assert.deepEqual(ladderFor(undefined), THINK_LEVELS);
  assert.deepEqual(ladderFor({}), THINK_LEVELS);
  assert.deepEqual(ladderFor({ supportedReasoningLevels: [] }), THINK_LEVELS);
  assert.deepEqual(ladderFor({ supportedReasoningLevels: ['default'] }), THINK_LEVELS, 'a ladder of only non-rungs falls back, not to [off] alone');
  assert.deepEqual(ladderFor({ supportedReasoningLevels: 'high' }), THINK_LEVELS, 'a non-array is not a ladder');
  assert.deepEqual(THINK_LEVELS, ['off', 'low', 'medium', 'high'], 'the unreported fallback is the four rungs');
});

test('D-T09 every rung THINKING_LEVELS can carry has a label and a slider position',async t=>{
  const page=await composerPage(t);
  const levels=['off','minimal','low','medium','high','xhigh','max','ultra'];
  const names=['不思考','极低','低','中','高','极高','最大','超强'];
  assert.deepEqual(ladderFor({supportedReasoningLevels:levels}),levels);
  await page.evaluate(levels=>{
    window.H.state.models[0].supportedReasoningLevels=['none','default',...levels];
    window.H.composer.sync();
  },levels);
  const select=page.locator('#sel-thinking');
  assert.deepEqual(await select.locator('option').allTextContents(),names);
  assert.deepEqual(await select.locator('option').evaluateAll(options=>options.map(o=>o.value)),levels);
  for(const [i,name] of names.entries()){
    await page.locator('#think-range').evaluate((el,i)=>{el.value=String(i);el.dispatchEvent(new Event('input',{bubbles:true}));},i);
    assert.equal(await select.inputValue(),levels[i]);
    assert.equal(await page.locator('#think-range').getAttribute('aria-valuetext'),name);
  }
  assert.match(await page.locator('#think-evidence').textContent(),/无官方算力凭据/);
});

test('D-T10 syncThinkSlider rewrites the select options to the ladder (live DOM contract)',async t=>{
  const page=await composerPage(t);
  for(const levels of [['low','medium','high','ultra'],['minimal','max'],['high']]){
    const options=await page.evaluate(levels=>{
      const {H}=window;
      H.state.models[0].reasoningSpec={supported:levels};
      H.composer.sync();
      return [...document.getElementById('sel-thinking').options].map(option=>option.value);
    },levels);
    assert.deepEqual(options,levels,'the select must contain only this model’s advertised options');
    assert.equal(await page.locator('#think-range').getAttribute('max'),String(Math.max(1,levels.length-1)));
  }
});
