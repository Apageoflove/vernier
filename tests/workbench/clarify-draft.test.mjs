import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {workbench} from './alignment-ui-fixture.mjs';

test('clarify with revisions and skips writes only an approved draft and can undo',async t=>{
  const {page,input,sends,requests}=await workbench(t);
  const open=page.locator('#btn-prompt-clarify');
  const dialog=page.getByRole('dialog',{name:'聊透需求'});
  const next=async value=>{
    await dialog.locator('#clarify-answer').fill(value);
    await dialog.locator('#clarify-answer').press('Control+Enter');
  };
  await open.click();
  await next('  ');
  assert.match(await dialog.innerText(),/谁会使用它/);
  await dialog.getByText('取消',{exact:true}).click();
  await input.fill('修复权限选择');
  await open.click();
  await next('保留最近确认的值');
  await next('只改工具栏');
  await dialog.getByText('上一问').click();
  await next('保留原审批条件');
  if(process.env.VERNIER_CAPTURE)await dialog.screenshot({path:join(process.env.VERNIER_CAPTURE,'clarify.png')});
  await next('重连后核对');
  await dialog.getByText('预览草稿').click();
  await dialog.getByText('应用到草稿').click();
  assert.equal(await input.inputValue(),'修复权限选择\n\n目标\n保留最近确认的值\n\n边界\n保留原审批条件\n\n验收标准\n重连后核对');
  await page.locator('#btn-undo-prompt-draft').click();
  assert.equal(await input.inputValue(),'修复权限选择');
  await open.click();
  await page.evaluate(()=>H.actions.open('beta'));
  await dialog.getByText(/会话已变更/).waitFor();
  assert.ok(await dialog.locator('#clarify-answer').isDisabled());
  assert.equal(sends().length,0);
  assert.ok(!requests.some(r=>r.path.endsWith('/prompt-optimize')));
});
