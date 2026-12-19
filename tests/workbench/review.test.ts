/** Verify the explicit operator review and revalidation of a recorded receipt. */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { test } from 'node:test';
import { WorkbenchController } from '../../src/workbench/controller.ts';
import { tmpRoot } from '../helpers/platform.ts';

test('read output stays in review until acknowledged, and a stale receipt is visible on reopen', async () => {
  const root = mkdtempSync(`${tmpRoot}/harness-board-review-`);
  const actions: string[] = [];
  let changed = false;
  const board = new WorkbenchController(root, async (action, args) => {
    actions.push(action);
    if (action === 'new') return { id: args.id, scope: [root], regression: [] };
    if (action === 'turn') return { modelId: 'fixture', text: '检查结果', toolEvents: [] };
    if (action === 'receipt') return { status: changed ? 'unverified' : 'finished', changed, recordedStatus:'finished', checks: [] };
    return {};
  });
  try {
    const task = await board.create({kind:'read',project:root,prompt:'检查项目',files:[],cases:[],modelId:'opendesign/deepseek-v4.1-flash'});
    await board.act(task.id,'run',{});
    await waitForStage('review');
    assert.equal(actions.includes('finish'),false);
    await assert.rejects(() => board.act(task.id,'accept',{note:''}));
    await board.act(task.id,'accept',{note:'已人工核对'});
    await waitForStage('finished');
    changed = true;
    const state = await board.inspect(task.id);
    assert.equal(state.stage,'finished');
    assert.equal(state.stale,true);
    assert.equal(state.receipt?.changed,true);

    async function waitForStage(stage: string) {
      for(let i=0;i<40 && board.detail(task.id).stage!==stage;i++) await new Promise(resolve=>setTimeout(resolve,10));
      assert.equal(board.detail(task.id).stage,stage);
    }
  } finally { await board.close(); }
});
