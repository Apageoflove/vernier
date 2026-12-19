import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { emptyChanges, learningRuns } from '../../src/chat/learning.ts';
import { defaultSettings } from '../../src/chat/store.ts';
import { requirePlaywrightRoot } from './playwright-root.mjs';
import { localChromium } from '../../src/workbench/preview-chromium.ts';
import { startWorkbench } from '../../src/workbench/server.ts';

test('learning settings render the persisted API outcomes and preserve ambiguous legacy writes', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = learningRuns(db);
  const memoryProposals = [{target:'user', action:'add', text:'偏好周报'}];
  const skills = [{name:'check-build', action:'create'}];
  for (const [outcome, changes] of [
    ['wrote', {added:[{target:'user', text:'旧记录'}], skills}],
    ['applied', {skills}], ['proposed', {memoryProposals}], ['mixed', {skills, memoryProposals}],
  ]) {
    const row = store.start({conversationId:'c', turnId:null, modelId:null, reason:'manual'});
    store.finish(row.id, {outcome, changes:{...emptyChanges(), ...changes}});
  }
  const chat = {engine:{listConversations:() => []}, settings:{get:defaultSettings}, models:{list:() => []},
    skills:{list:() => []}, bus:{since:() => [], subscribe:() => () => {}},
    learning:{runs:limit => store.list(limit), reviewEnabled:() => true}};
  const board = await startWorkbench({}, {port:0, chat});
  t.after(() => board.close());
  const {chromium} = await import(pathToFileURL(join(requirePlaywrightRoot(), 'playwright/node_modules/playwright/index.mjs')));
  const browser = await chromium.launch({executablePath:localChromium()});
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(board.url);
  await page.waitForFunction(() => window.H?.state.settings);
  const outcomes = await page.evaluate(async () => {
    const empty = {entries:[],history:0,limit:10,chars:0};
    H.api.memory = async () => ({memory:'',user:'',revision:'0'});
    H.api.memoryEntries = async () => ({targets:{memory:empty,user:empty}});
    const {runs} = await H.api.learningRuns(10);
    H.settings.open('learning');
    return runs.map(run => run.outcome);
  });
  assert.deepEqual(outcomes, ['mixed','proposed','applied','wrote']);
  await page.locator('.run-item').first().waitFor();
  assert.deepEqual(await page.locator('.run-outcome').allTextContents(), ['部分已写入，记忆建议待审批','已提交记忆建议，待审批','已写入','历史回顾记录']);
  const [mixed, proposed, applied, legacy] = await page.locator('.run-changes').allTextContents();
  assert.match(mixed, /待审批：用户画像新增「偏好周报」/);
  assert.match(mixed, /已写入：技能 check-build/);
  assert.doesNotMatch(proposed, /已写入/);
  assert.doesNotMatch(applied, /待审批/);
  assert.match(legacy, /生效状态未记录.*旧记录/);
  assert.match(legacy, /已写入：技能 check-build/);
});
