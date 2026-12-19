import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { startWorkbench } from '../../src/workbench/server.ts';
import { requirePlaywrightRoot } from './playwright-root.mjs';
import { localChromium } from '../../src/workbench/preview-chromium.ts';

 test('file review opens the selected turn and refreshes same-length edits', async () => {
  const conversation = {id:'review', title:'逐文件审阅', mode:'build', project:process.cwd(), origin:'user', updatedAt:new Date().toISOString()};
  const change = (name, value) => ({kind:'change', id:`file:${name}`, change:{path:name, line:1, before:'0', after:value, patch:`@@ -1 +1 @@\n-0\n+${value}`, truncated:false}});
  const turns = ['first','second'].map((id, i) => ({id, conversationId:'review', userText:id, status:'done', attachments:[], blocks:[change('a.js', String(i+1)), change('b.js','b')]}));
  const chat = {engine:{listConversations:()=>[conversation], getConversation:()=>({conversation, turns})}, settings:{get:()=>({bot:{channels:[]}})}, models:{list:()=>[]},skills:{list:async()=>[]},bus:{since:()=>[],subscribe:()=>()=>{}}};
  const board = await startWorkbench({}, {port:0,chat});
  let browser;
  try {
    const {chromium} = await import(pathToFileURL(join(requirePlaywrightRoot(),'playwright/node_modules/playwright/index.mjs')));
    browser = await chromium.launch({executablePath:localChromium()});
    const page = await browser.newPage({viewport:{width:1440,height:900}});
    page.setDefaultTimeout(3500);
    await page.goto(board.url);
    await page.getByText(conversation.title,{exact:true}).first().click();
    const cards = page.locator('.change-card[data-block-id="file:a.js"]');
    await cards.first().click();
    const file = id => page.locator(`#pane-changes [data-turn-id="${id}"] details[data-block-id="file:a.js"]`);
    assert.equal(await file('first').locator('.add .code').textContent(), '1');
    await file('first').locator('summary').click();
    await file('first').evaluate(el => new Promise(resolve => requestAnimationFrame(() => resolve(el.open))));
    await cards.last().press('Enter');
    assert.equal(await file('second').locator('.add .code').textContent(), '2');
    assert.equal(await file('first').evaluate(el => el.open), false, 'other turn stays collapsed');
    await page.evaluate(() => {
      const c = H.state.turns.find(t=>t.id==='second').blocks[0].change;
      c.patch = c.patch.replace('+2', '+3'); c.after = '3';
      H.panels.refresh();
    });
    await file('second').locator('.add .code').filter({hasText:'3'}).waitFor();
    assert.equal(await page.locator('#pane-changes details[data-block-id="file:b.js"]').count(), 2);
  } finally { await browser?.close(); await board.close(); }
});


test('Changes search matches literal preview rows and paths within the current conversation', async () => {
  const project = process.cwd();
  const conversation = { id: 'search', title: '差异搜索用例', mode: 'build', project, origin: 'user', updatedAt: new Date().toISOString() };
  const other = { ...conversation, id: 'other', title: '另一个对话' };
  const change = (id, path, fields) => ({ kind: 'change', id, change: { path, line: 1, before: '', after: '', truncated: false, ...fields } });
  const turns = [
    { id: 'older', conversationId: conversation.id, userText: 'older', status: 'done', attachments: [], blocks: [
      change('literal', 'src/[Needle].js', { patch: '@@ -1,2 +1,2 @@\r\n--- [Needle]\r\n+++ [Needle]\r\n context' }),
    ] },
    { id: 'newer', conversationId: conversation.id, userText: 'newer', status: 'done', attachments: [], blocks: [
      change('fallback', 'src/fallback.js', { line: 7, after: 'Stored [needle] <b>\nordinary value' }),
      change('binary', 'assets/opaque.bin', { previewState: 'binary', after: 'hidden-binary' }),
      change('truncated', 'src/truncated.js', { patchTruncated: true }),
      change('capped', 'src/capped.js', { patch: '@@ -0,0 +1,2000 @@\n' + '+ordinary value\n'.repeat(1998) + '+edge-preview\n+outside-preview' }),
    ] },
  ];
  const chat = {
    engine: { listConversations: () => [conversation, other], getConversation: id => id === other.id ? { conversation: other, turns: [] } : { conversation, turns } },
    settings: { get: () => ({ bot: { channels: [] } }) }, models: { list: () => [] }, skills: { list: async () => [] }, bus: { since: () => [], subscribe: () => () => {} },
  };
  const board = await startWorkbench({}, { port: 0, chat });
  let browser;
  try {
    const { chromium } = await import(pathToFileURL(join(requirePlaywrightRoot(), 'playwright/node_modules/playwright/index.mjs')));
    browser = await chromium.launch({ executablePath: localChromium() });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(4000);
    await page.route('**/api/explorer/git', route => route.fulfill({ json: { repository: true, staged: '', unstaged: '', untracked: ['git-only-result.txt'], truncated: false } }));
    await page.goto(board.url);
    await page.getByText(conversation.title, { exact: true }).first().click();
    await page.locator('.change-card[data-block-id="literal"]').click();
    const pane = page.locator('#pane-changes');
    const file = id => pane.locator(`details[data-block-id="${id}"]`);
    const query = pane.getByRole('searchbox', { name: '搜索本对话的差异' });
    const result = value => pane.getByRole('status').filter({ hasText: value }).waitFor();
    const active = pane.locator('.diff-search-active');
    const activeMark = active.locator('mark');
    const isOpen = locator => locator.evaluate(el => el.open);
    await file('literal').locator('summary').click();
    assert.equal(await isOpen(file('literal')), false);
    await pane.getByRole('button', { name: '查看工作区 Git 差异' }).click();
    await pane.getByText('git-only-result.txt').waitFor();
    await query.fill('[needle]');
    await result('1 / 4 条');
    assert.equal(await activeMark.textContent(), '[needle]');
    assert.equal(await active.locator('.ln').last().textContent(), '7');
    assert.equal(await active.locator('.code').textContent(), 'Stored [needle] <b>');
    assert.equal(await active.locator('b').count(), 0);
    assert.equal(await isOpen(file('literal')), false);
    await query.press('Enter');
    await result('2 / 4 条');
    assert.match(await active.textContent(), /\[Needle\]\.js/);
    assert.equal(await isOpen(file('literal')), false, 'path match is visible in the collapsed summary');
    await pane.getByRole('button', { name: '下一条匹配' }).click();
    await result('3 / 4 条');
    assert.equal(await active.locator('.code').textContent(), '-- [Needle]');
    assert.equal(await isOpen(file('literal')), true);
    await query.press('Enter');
    await result('4 / 4 条');
    assert.equal(await active.locator('.code').textContent(), '++ [Needle]');
    await query.press('Enter');
    await result('1 / 4 条');
    assert.equal(await isOpen(file('literal')), false);
    await query.press('Shift+Enter');
    await result('4 / 4 条');
    await page.evaluate(() => {
      const change = H.state.turns.find(turn => turn.id === 'older').blocks[0].change;
      change.patch = change.patch.replace('+++ [Needle]', '+++ [NEEDLE]');
      H.panels.refresh();
    });
    await activeMark.filter({ hasText: '[NEEDLE]' }).waitFor();
    assert.equal(await query.inputValue(), '[needle]');
    assert.equal(await query.evaluate(el => el === document.activeElement), true);
    await result('4 / 4 条');
    await query.press('Escape');
    assert.equal(await active.count(), 0);
    assert.equal(await isOpen(file('literal')), false);
    await pane.getByText('git-only-result.txt').waitFor();
    for (const value of ['hidden-binary', 'outside-preview', 'git-only-result.txt']) {
      await query.fill(value);
      await result('0 条匹配');
    }
    await pane.getByText('未搜索全部 Diff 行 · 1 处无文本预览 · 1 处 Diff 已截短 · 1 行超出预览上限').waitFor();
    await query.fill('edge-preview');
    await result('1 / 1 条');
    assert.equal(await activeMark.evaluate(mark => {
      const bounds = mark.getBoundingClientRect();
      const patch = mark.closest('.patch').getBoundingClientRect();
      const pane = mark.closest('.pane').getBoundingClientRect();
      const header = pane.top + mark.closest('.pane').querySelector('.changes-head').offsetHeight;
      return bounds.top >= Math.max(patch.top, header) && bounds.bottom <= Math.min(patch.bottom, pane.bottom);
    }), true, 'a match deep in the diff scrolls into the visible panel');
    await query.fill('assets/opaque.bin');
    await result('1 / 1 条');
    assert.match(await active.textContent(), /opaque\.bin/);
    await pane.getByRole('button', { name: '清除搜索' }).click();
    assert.equal(await query.inputValue(), '');
    await query.fill('assets/opaque.bin');
    await result('1 / 1 条');
    await page.getByText(other.title, { exact: true }).first().click();
    await page.evaluate(() => H.panels.show('changes'));
    await pane.getByText('这个对话还没有改动文件。').waitFor();
    assert.equal(await query.inputValue(), '');
    await query.fill('[needle]');
    await result('0 条匹配');
  } finally { await browser?.close(); await board.close(); }
});
