// Exercise the exact wire data for local geometry, paid plans and configuration updates.
import test from 'node:test';
import assert from 'node:assert/strict';
import { configuration, example, geometry, media, money, safeError } from '../../presentation/library-model.ts';

const local={id:'desk',plugin:'sculta' as const,enabled:true,rate:0,limit:0};
const video={id:'movie',plugin:'orchestral' as const,enabled:false,rate:452,limit:2000,
  endpoint:'https://media.example.org/jobs',modelId:'local/video'};
test('configuration serializes only writable fields and refuses credentials or invalid prices',()=>{
  const draft={...video,revision:4,deleted:false,key:'never'};
  assert.deepEqual(configuration(draft),video);
  assert.deepEqual(configuration({...draft,...local}),local);
  for (const endpoint of ['file:///E:/x','https://token@bad','https://bad/?key=private','https://bad/#private','https://bad:999']) {
    assert.throws(()=>configuration({...video,endpoint}));
  }
  for (const patch of [{id:'../desk'},{modelId:''},{rate:1.5},{limit:-1},{limit:2**53}])
    assert.throws(()=>configuration({...video,...patch}));
  assert.equal(money(450000),'$0.450000');
  assert.equal(money(1),'$0.000001');
});
test('local Pipe keeps scene and revision, including zero, and blocks preload and invalid bytes',()=>{
  assert.equal(example,'flange=box(40,20,4)|cut(cyl(5,10))');
  assert.deepEqual(geometry('flange',0,example),{scene:'flange',baseRevision:0,code:example});
  for(const code of ['','// load("path")','units("m")','木'.repeat(11000)]) assert.throws(()=>geometry('a',0,code));
  assert.throws(()=>geometry('..',0,example));
  assert.throws(()=>geometry('a',-1,example));
});
test('redo retains shot order, locks every other prompt and strips foreign fields',()=>{
  const a={id:'a',prompt:'framing',seconds:2}, b={id:'b',prompt:'cut',seconds:6};
  const base={id:'original',shots:[a,b]};
  const changed={...b,prompt:'fade'};
  assert.deepEqual(media([{...a,key:'x'},b] as typeof a[]),{shots:[a,b]});
  assert.deepEqual(media([a,changed],base,'b'),{shots:[a,changed],baseJobId:'original',redoShotId:'b'});
  for(const shots of [[b,a],[a],[changed,b],[{...a,seconds:3},changed]])
    assert.throws(()=>media(shots,base,'b'));
  assert.throws(()=>media([a,b],base,'no'));
  for(const shots of [[],[a,a], [{...a,seconds:9}],[{...a,prompt:'木'.repeat(700)}],
    Array.from({length:5},(_,i)=>({...b,id:String(i)}))]) assert.throws(()=>media(shots));
});
test('untrusted failure bodies never reach the view',()=>{
  for(const status of [0,400,403,404,409,500]) {
    const error=Object.assign(Error('private-key https://private'),{status});
    assert.doesNotMatch(safeError(error),/private/);
    if(status===409) assert.match(safeError(error),/冲突/);
  }
});
