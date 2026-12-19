// Native settings search and running-turn queue exercised in the current Svelte workbench.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { Page } from 'playwright';
import type { Host } from '../../presentation/composer-host.ts';

// Only browser callbacks read this global. Use the same turn schema as the mounted queue.
declare const H: { state: Pick<Host['state'], 'turns'>; composer: { sync(): void } };

const assets = new URL('../../workbench/', import.meta.url);
const read = (name: string) => readFileSync(new URL(name, assets), 'utf8');

const {workbench}=await import(new URL('./next-composer-fixture.mjs',import.meta.url).href);
test('settings has a search box that narrows the categories', async t=>{
  const {page}: {page: Page} = await workbench(t);
  await page.locator('#btn-settings').click();
  const search=page.getByRole('searchbox',{name:'搜索设置'}),rows=page.locator('.set-nav-item');
  await search.waitFor();
  const classes = await search.getAttribute('class');
  assert.ok(classes, 'the settings search must expose its styling classes');
  assert.match(classes,/\binput set-search\b/);
  const initial=await rows.allTextContents();
  assert.ok(initial.length>1);
  await search.fill(initial[0]);
  assert.deepEqual(await rows.allTextContents(),initial.filter((name:string)=>name.includes(initial[0])));
  await search.fill('__no_match__');
  // Empty searches retain all core sections, with the no-match notice from the original UI.
  const {sections}=await import('../../presentation/settings-state.ts');
  assert.deepEqual(await rows.allTextContents(),sections.map(([,label])=>label));
  assert.equal(await page.locator('.set-nav-empty').innerText(),'没有匹配的分类');
  await search.press('Escape');
  if(await search.isVisible())await search.press('Escape');
  await page.locator('#btn-settings').click();
  assert.equal(await search.inputValue(),'');
  assert.deepEqual(await rows.allTextContents(),initial);
});

test('the settings search keeps the nav selector the other tests rely on',async t=>{
  const {page}: {page: Page} = await workbench(t);
  await page.locator('#btn-settings').click();
  await page.locator('.set-nav .set-nav-item').first().waitFor();
  assert.ok(await page.locator('.set-nav .set-nav-item').count()>1);
});

test('the send queue lists the messages already handed to the running turn',async t=>{
  const {page}: {page: Page} = await workbench(t);
  const queue=page.locator('#send-queue');
  assert.equal(await queue.getAttribute('role'),'list');
  await page.evaluate(()=>{
    H.state.turns=[{id:'turn-1',conversationId:'alpha',status:'running',messages:[
      {id:'initial-1',kind:'initial',text:'原文'},
      {id:'steer-1',kind:'steer',text:'补充'},
      {id:'follow-up-1',kind:'followUp',text:'稍后'},
    ]}];
    H.composer.sync();
  });
  assert.ok(await queue.isVisible());
  assert.deepEqual(await queue.locator('.send-queue-tag').allTextContents(),['引导','排队']);
  assert.deepEqual(await queue.locator('.send-queue-text').allTextContents(),['补充','稍后']);
  await page.evaluate(()=>{
    H.state.turns=[];H.composer.sync();
  });
  assert.ok(await queue.isHidden());
  assert.equal(await queue.locator(':scope > *').count(),0);
});

test('the send queue styles use defined tokens only', () => {
  const css = read('components.css');
  const block = css.slice(css.indexOf('.send-queue {'), css.indexOf('.send-queue-pos'));
  assert.ok(block.length > 0, 'send-queue styles are missing');
  for (const token of block.match(/var\(--[a-z0-9-]+\)/g) ?? []) {
    const name = token.slice(4, -1);
    assert.ok(read('tokens.css').includes(`${name}:`) || read('components.css').includes(`${name}:`), `undefined token ${token}`);
  }
  // A hidden queue must not occupy space; display:flex would otherwise override the hidden attribute.
  assert.match(block, /\.send-queue\[hidden\] \{ display: none; \}/);
});
