import test from 'node:test';
import assert from 'node:assert/strict';
import {workbench} from './alignment-ui-fixture.mjs';

test('older patch, reconnect and delayed detail never undo a confirmed permission',async t=>{
  const {page,emit,disconnect,requests}=await workbench(t);
  await page.evaluate(()=>{
    const original={...H.current(),permission:'auto-edit',revision:1};
    H.state.convs.set(original.id,original);
    H.api.update=async (id,patch)=>{
      if(patch.thinking) return new Promise(resolve=>{window.finishOld=()=>resolve({...original,thinking:'high',revision:2})});
      if(patch.permission==='full') throw Error('保存失败');
      return {...original,...patch,revision:3};
    };
    window.pending=H.actions.patchCurrent({thinking:'high'});
    window.readConversation=H.api.conversation;
    H.api.conversation=()=>new Promise(resolve=>{window.finishOpen=()=>resolve({conversation:original,turns:[]})});
    window.opening=H.actions.open(original.id);
  });
  await page.locator('#chip-permission').click();
  await page.locator('[data-permission=all]').click();
  await page.waitForFunction(()=>H.current().permission==='all');
  await page.evaluate(async()=>{
    window.finishOld(); window.finishOpen();
    await Promise.all([window.pending,window.opening]);
    await H.actions.patchCurrent({permission:'full'});
  });
  assert.equal(await page.evaluate(()=>H.current().permission),'all');
  const stale=await page.evaluate(()=>({...H.current(),permission:'auto-edit',revision:2}));
  emit({type:'conversation',conversation:stale,seq:1});
  await page.waitForFunction(()=>H.state.lastSeq===1);
  await page.evaluate(()=>{
    H.api.conversation=window.readConversation;
    return H.actions.open('beta');
  });
  assert.equal(await page.evaluate(()=>H.current().id),'beta');
  disconnect();
  await page.waitForResponse(r=>r.url().endsWith('/bootstrap'),{timeout:8000});
  await page.evaluate(()=>H.actions.open('alpha'));
  assert.ok(requests.filter(r=>r.path==='/api/chat/events').length>=2);
  assert.equal(await page.evaluate(()=>H.current().permission),'all');
  await page.locator('#chip-permission').click();
  assert.equal(await page.locator('[data-permission=all]').getAttribute('aria-checked'),'true');
});

test('pending approval reveals a complete long command, affected targets and expiry without approving it',async t=>{
  const command='Write-Output '+ 'x'.repeat(560)+' --token [REDACTED] --tail';
  const card={id:'approval:check',kind:'approval',approvalId:'check',toolName:'powershell',decision:'pending',
    summary:'仅本次前台执行',expiresAt:'2026-12-23T12:15:00Z',impact:{targets:['fixture.txt'],files:1},
    context:{command,mode:'ask',scope:'主会话',isolation:'one-shot',project:'E:/fixture'}};
  const {page,requests}=await workbench(t,{turns:[{id:'test',conversationId:'alpha',status:'running',
    startedAt:'2026-12-23T12:00:00Z',userText:'检查命令',blocks:[card],attachments:[]}]});
  const approval=page.locator('.approval').first();
  await approval.getByText('查看完整命令与工作目录').click();
  assert.equal(await approval.locator('pre').textContent(),command);
  assert.match(await approval.innerText(),/影响目标.*fixture.txt/);
  assert.match(await approval.innerText(),/有效至/);
  assert.equal(await approval.getByText('本会话总是允许').count(),0);
  assert.equal(requests.filter(r=>r.path.includes('/approvals/')).length,0);
});
