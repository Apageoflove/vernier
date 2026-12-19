// Exercise the browser's own bitmap decoder, clipboard, rich selection and keyboard history offline.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {composerPage} from './next-composer-fixture.mjs';

test('a mixed PNG transfer preserves literal text, atomic deletion, undo and the original bytes on send',async t=>{
  const page=await composerPage(t);
  const original=await page.evaluate(async()=>{
    window.sent=[];
    H.actions.send=async(text,attachments)=>window.sent.push({text,attachments});
    H.composer.setText('编😀码');
    const input=document.querySelector('#input');
    input.setSelectionRange(3,3);
    const canvas=document.createElement('canvas');
    canvas.width=8;canvas.height=6;
    const context=canvas.getContext('2d');
    context.fillStyle='#185ea1';context.fillRect(0,0,8,6);
    const png=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));
    const data=new DataTransfer();
    data.items.add(new File([png],'sample.png',{type:png.type}));
    data.setData('text/plain','文字');
    const native=input.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
    return {native,base64:canvas.toDataURL().split(',')[1]};
  });
  assert.equal(original.native,false);
  const surface=page.locator('#attachments'),input=page.locator('#input');
  await surface.locator('img.att-thumb').waitFor({state:'visible'});
  assert.equal(await input.inputValue(),'编😀文字码');
  assert.deepEqual(await surface.evaluate(el=>Array.from(el.children,n=>n.dataset.attId?n.contentEditable:n.textContent)),
    ['编😀文字','false','码']);
  await page.keyboard.press('Backspace');
  assert.equal(await surface.locator('[data-att-id]').count(),0);
  assert.equal(await input.inputValue(),'编😀文字码');
  await page.keyboard.press('Control+z');
  assert.equal(await surface.locator('[data-att-id]').count(),1);
  await page.keyboard.press('Control+z');
  assert.equal(await input.inputValue(),'编😀码');
  assert.equal(await surface.locator('[data-att-id]').count(),0);
  await page.keyboard.press('Control+Shift+z');
  await page.keyboard.press('Enter');
  const sent=await page.evaluate(()=>window.sent);
  assert.equal(sent.length,1);
  assert.equal(sent[0].text,'编😀文字码');
  assert.equal(sent[0].attachments.length,1);
  const [item]=sent[0].attachments;
  assert.deepEqual([item.kind,item.textOffset,item.width,item.height,item.mime,item.dataBase64],
    ['image',5,8,6,'image/png',original.base64]);
});
