// Exercise text/attachment coordinates and immutable draft snapshots without a browser.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';

const source = new URL('../../presentation/composer-document.ts', import.meta.url);

/** Build a positioned chip with stable identity, as produced by the attachment pipeline. */
function image(id, textOffset) {
  return {id, kind:'image', name:id, token:'@图片'+id, mime:'image/png', status:'ready', textOffset};
}

test('atomic rich selection replaces one of two adjacent images, then restores both caret sides', async () => {
  assert.ok(existsSync(source), 'typed composer document missing');
  const {ComposerDocument, runs, offset} = await import(source);
  const a=image('1',3), b=image('2',3);
  const doc=new ComposerDocument('甲😀乙',[a,b]);
  assert.equal(offset('甲😀乙',2),1);
  doc.select(4,5);
  doc.replace('改');
  assert.deepEqual(runs(doc.text,doc.items),['甲😀',a,'改乙']);
  assert.deepEqual(doc.nativeRange(),[4,4]);
  assert.ok(doc.history(-1));
  assert.deepEqual(doc.selection,[4,5]);
  assert.deepEqual(doc.items,[a,b]);
  assert.ok(doc.history(1));
  assert.equal(doc.text,'甲😀改乙');
});

test('a mixed paste is one undo and a rewrite can restore the original anchors',async()=>{
  const {ComposerDocument,runs}=await import(source);
  const a=image('1',1), b=image('2',0);
  const doc=new ComposerDocument('甲乙',[a]);
  doc.select(1);
  doc.replace('片',[b]);
  assert.deepEqual(runs(doc.text,doc.items),['甲片',b,a,'乙']);
  assert.deepEqual(doc.items.map(x=>x.textOffset),[2,2]);
  doc.history(-1);
  assert.equal(a.textOffset,1);
  doc.setText('替换');
  assert.equal(a.textOffset,0);
  doc.history(-1);
  assert.deepEqual(doc.selection,[1,1]);
  assert.deepEqual(runs(doc.text,doc.items),['甲',a,'乙']);
});

test('typing at repeated characters uses the native beforeinput selection and preserves unpositioned history',async()=>{
  const {rebase,sort}=await import(source);
  const a=image('1',2), b=image('2',undefined);
  rebase([a,b],'aaa','aaaa',[1,1]);
  assert.equal(a.textOffset,3);
  assert.equal(b.textOffset,undefined);
  assert.deepEqual(sort('aaaa',[b,a]),[a,b]);
});
