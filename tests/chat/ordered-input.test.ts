/** Check ordered inputs at the provider transform after normal SDK image loading. */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {placeImageReferences,prepareInput,prefixPrompt} from '../../src/chat/engine-input.ts';
import type {Attachment,ModelInfo,TurnBlock} from '../../src/chat/types.ts';

/** Mimic the SDK retaining text before the decoded image array. */
function parts(text:string, offsets:number[], prefix='', vision=true) {
  const items:Attachment[]=offsets.map((textOffset,i)=>({kind:'image',textOffset,name:'pic',dataBase64:String(i),mime:'image/png'}));
  const model:ModelInfo={id:'m',label:'M',source:'custom',providerId:'p',api:'openai-completions',toolCall:false,
    reasoning:false,vision,contextWindow:1000,maxOutputTokens:100,pricing:null};
  const blocks=new Map<string,TurnBlock>();
  const prepared=prepareInput(process.cwd(),text,items,model,{
    get:id=>blocks.get(id),ids:()=>[...blocks.keys()],upsert:block=>{blocks.set(block.id,block);},
    delta(){},touch(){},toolStart(){},toolEnd(){},
  });
  return placeImageReferences([{type:'text',text:prefixPrompt(prefix,prepared.text)},...prepared.images])
    .map(item=>item.type==='image'?'image'+item.data:item.text);
}
test('host emits exact text/image/text, including co-located images and a prefix',()=>{
  assert.deepEqual(parts('看这里',[1]),['看','image0','这里']);
  assert.deepEqual(parts('看🙂这里',[1,3,3],'规则'),['规则\n\n看','image0','🙂','image1','image2','这里']);
  assert.deepEqual(parts('这里',[0,2]),['image0','这里','image1']);
  assert.deepEqual(parts('看这里',[1],'',false),['看这里']);
  assert.deepEqual(parts('看@图片1这里',[1]),['看','image0','@图片1这里']);
});
test('bad UTF-16 anchors never silently move a picture',()=>{
  for(const at of [-1,2,99,0.2]) assert.throws(()=>parts('看🙂这里',[at]));
});
