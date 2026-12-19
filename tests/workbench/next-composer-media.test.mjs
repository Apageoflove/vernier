// Attachment contracts for ordinary sends, media capability changes and protected rewinds.
import test from 'node:test';
import assert from 'node:assert/strict';
const media=new URL('../../presentation/composer-media.ts',import.meta.url);

test('payload never leaks editor fields or changes literal text on mixed reference sends',async()=>{
  const {encode,modelCaps}=await import(media);
  const caps=modelCaps([{id:'vision',vision:true}],'vision');
  const photo={kind:'image',mime:'image/png',name:'x',token:'@图片1',textOffset:0,dataBase64:'AA==',status:'ready',url:'blob:test'};
  const file={kind:'file',path:'a',textOffset:0,status:'ready'};
  const [named]=encode([photo],'看@图片1',caps);
  assert.deepEqual(named,{kind:'image',mime:'image/png',name:'x',reference:'@图片1',dataBase64:'AA=='});
  assert.deepEqual(encode([file,photo],'看@图片1',caps),[{kind:'file',path:'a',textOffset:0},{...named,textOffset:5}]);
  assert.throws(()=>encode([photo],'',modelCaps([{id:'text'}],'text')),/模型/);
  assert.throws(()=>encode([{...photo,status:'processing'}],'',caps),/处理/);
});

test('protected originals cannot be reconstructed, native video is sent only to its own scope',async()=>{
  const {restoreChips,toPayload,modelCaps,frameTimes}=await import(media);
  const item={kind:'video',name:'clip',path:'path',mime:'video/mp4',original:{scope:'a',dataBase64:'AQ=='},frames:[]};
  assert.throws(()=>restoreChips([item]),/原片/);
  assert.equal(toPayload(item).original,undefined);
  const caps=modelCaps([{id:'v',video:true,api:'openai-completions',nativeVideoScope:'a'}],'v');
  assert.deepEqual(toPayload(item,caps).original,item.original);
  assert.deepEqual(frameTimes(20),[2.5,7.5,12.5,17.5]);
});

test('IME grace, dynamic reasoning levels and one-shot scope reject unsafe fallbacks',async()=>{
  const {imeBlocks,ladderFor,scopeInfo}=await import(media);
  assert.equal(imeBlocks({key:'Enter'},{compositionEndAt:50},70),true);
  assert.equal(imeBlocks({key:'Enter',keyCode:229},{},100),true);
  assert.deepEqual(ladderFor({supportedReasoningLevels:['none','default','high','HIGH','max']}),['off','high','max']);
  assert.deepEqual(ladderFor({reasoningSpec:{supported:['low','high']}}),['low','high']);
  assert.equal(scopeInfo('read-main').label,'本次只读 · 只用主线');
  assert.equal(scopeInfo('bad'),null);
});
