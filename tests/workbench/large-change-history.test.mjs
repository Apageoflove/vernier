// Exercise the shipped workbench's change history, search and review controls in offline Chromium.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { workbench } from './alignment-ui-fixture.mjs';

/** Reuse block ids across turns to catch any expansion state keyed by file alone. */
function turn(id, count) {
  return {
    id, conversationId: 'alpha', userText: id, status: 'done', attachments: [],
    endedAt: '2026-12-11T01:00:00.000Z',
    blocks: Array.from({ length: count }, (_, i) => {
      const after = 'shared-row ' + id + '-' + i;
      return { id: 'file-' + i, kind: 'change', fileRestoreEligible: true,
        change: { path: 'src/' + id + '/' + i + '.ts', line: 1, before: 'previous', after,
          patch: '@@ -1 +1 @@\n-previous\n+' + after, truncated: false } };
    }),
  };
}

/** Open history through the production command, without reading any real project or Git data. */
async function history(t, turns) {
  const { page } = await workbench(t, { turns });
  await page.evaluate(() => {
    H.state.settings.features.turnReview = true;
    H.panels.show('changes');
  });
  const pane = page.locator('#pane-changes');
  const rows = pane.locator('.chg-turn details.chg-file');
  const file = (id, i) => pane.locator(`[data-turn-id="${id}"] details[data-block-id="file-${i}"]`);
  return { page, pane, rows, file };
}

test('large multi-turn history keeps patch DOM bounded while searching and reviewing the last file', async t => {
  const { page, pane, rows, file } = await history(t, [turn('older', 32), turn('newer', 488)]);
  const patches = pane.locator('.chg-turn .patch');
  const last = file('older', 31);
  assert.equal(await rows.count(), 520);
  assert.match(await pane.locator('.pane-head .pane-sub').innerText(), /520 处文件改动.*\+520.*−520/);
  const initial = await patches.count();
  t.diagnostic(`520 change summaries, ${initial} initial patches`);
  assert.equal(initial, 0, 'large history should not create patch views on first render');
  assert.equal(await pane.locator('.chg-turn .file-tools, .chg-turn .change-file-restore').count(), 0);
  const search = pane.getByRole('searchbox', { name: '搜索本对话的差异' });
  await search.fill('src/older/31.ts');
  assert.equal(await last.locator('summary.diff-search-active').count(), 1);
  assert.equal(await patches.count(), 0, 'path hits do not require a patch');
  await search.fill('shared-row');
  assert.equal(await pane.locator('.diff-search-count').innerText(), '1 / 520 条');
  assert.equal(await patches.count(), 1);
  await search.press('Shift+Enter');
  assert.equal(await pane.locator('.diff-search-count').innerText(), '520 / 520 条');
  assert.equal(await last.locator('.diff-search-active .code').textContent(), 'shared-row older-31');
  assert.equal(await last.locator('mark').textContent(), 'shared-row');
  await page.waitForFunction(() => document.querySelectorAll('#pane-changes .chg-turn .patch').length === 1);
  await search.press('Escape');
  await patches.first().waitFor({ state: 'detached' });
  await page.evaluate(() => H.panels.showChange('older', 'file-31', { focus: true }));
  assert.equal(await last.locator('.add .code').textContent(), 'shared-row older-31');
  assert.ok(await last.locator('summary').evaluate(el => el === document.activeElement));
  assert.equal(await last.evaluate(el => el.open), true);
  assert.equal(await patches.count(), 1);
  await last.getByRole('button', { name: '双栏对比' }).click();
  assert.equal(await last.locator('.patch.side-by-side').count(), 1);
  await last.getByRole('button', { name: '标为已读' }).click();
  await last.getByRole('button', { name: '还原此文件' }).click();
  const dialog = page.getByRole('dialog', { name: '还原此文件' });
  assert.match(await dialog.innerText(), /第 1 轮[\s\S]*src\/older\/31\.ts/);
  await dialog.getByRole('button', { name: '取消' }).click();
  await dialog.waitFor({ state: 'detached' });
  await file('newer', 31).locator('summary').click();
  await file('newer', 31).locator('.patch').waitFor();
  await page.evaluate(() => H.panels.show('changes'));
  assert.equal(await patches.count(), 2, 'showChange and manual open both survive a redraw');
  assert.ok(await last.getByRole('button', { name: '已审阅' }).isVisible());
  await file('newer', 31).locator('summary').click();
  await file('newer', 31).locator('.patch').waitFor({ state: 'detached' });
  await page.evaluate(() => H.panels.showTurnReview('alpha', 'older'));
  assert.equal(await rows.count(), 32);
  assert.equal(await patches.count(), 32, 'a 32-file turn keeps the small view default');
  await pane.getByRole('button', { name: '查看全部改动' }).click();
  assert.equal(await patches.count(), 1, 'small-view defaults must not become explicit opens');
  assert.equal(await last.evaluate(el => el.open), true);
  assert.equal(await file('newer', 31).evaluate(el => el.open), false);
});

test('32 to 33 changes preserves explicit choices without turning automatic search opens into preferences', async t => {
  const { page, pane, rows, file } = await history(t, [turn('older', 32)]);
  const first = file('older', 0);
  assert.equal(await rows.count(), 32);
  assert.equal(await pane.locator('.chg-turn .patch').count(), 32);
  await first.locator('summary').click();
  await page.waitForFunction(() => !document.querySelector('#pane-changes details.chg-file').open);
  await page.evaluate(extra => { H.state.turns.push(extra); H.panels.show('changes'); }, turn('newer', 1));
  assert.equal(await rows.count(), 33);
  assert.equal(await pane.locator('.chg-turn .patch').count(), 0);
  await file('newer', 0).locator('summary').click();
  await file('newer', 0).locator('.patch').waitFor();
  const search = pane.getByRole('searchbox', { name: '搜索本对话的差异' });
  await search.fill('shared-row older-0');
  assert.ok(await first.locator('mark').isVisible());
  await search.press('Escape');
  await first.locator('.patch').waitFor({ state: 'detached' });
  const second = file('older', 1);
  await search.fill('shared-row older-1');
  assert.ok(await second.locator('mark').isVisible());
  await second.locator('summary').click();
  await second.locator('.patch').waitFor({ state: 'detached' });
  await search.press('Escape');
  await page.evaluate(() => H.panels.showTurnReview('alpha', 'older'));
  assert.equal(await first.evaluate(el => el.open), false);
  assert.equal(await second.evaluate(el => el.open), false, 'keep an explicit close of a search-opened file');
  assert.equal(await pane.locator('.chg-turn .patch').count(), 30);
  await pane.getByRole('button', { name: '查看全部改动' }).click();
  assert.equal(await file('newer', 0).evaluate(el => el.open), true);
  assert.equal(await pane.locator('.chg-turn .patch').count(), 1);
});
