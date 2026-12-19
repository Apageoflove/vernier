// Check pane geometry and keyboard sizing without a browser or a running backend.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { measure, adjust, preferences, fitActions } from '../../presentation/layout.ts';

test('C2 keeps the preferred widths after shrinking, and never inverts the range', () => {
  const prefs = preferences({left:232, right:1080, open:true});
  for (const [width, left, right, center] of [[1920,232,1080,592],[1440,232,712,480],[880,48,320,496],[720,0,648,720],[1920,232,1080,592]]) {
    // The 880 example uses a 320px preference. A wider preference may use the remaining 16px.
    const layout = measure(width, width===880 ? {...prefs,right:320} : prefs);
    assert.deepEqual([layout.left,layout.right,layout.center], [left,right,center]);
    assert.equal(layout.overlay,width===720);
  }
  assert.equal(measure(880,prefs).right,336);
  assert.equal(measure(1280,{...prefs,collapsed:true}).right,736);
  assert.equal(measure(1280,prefs,true).right,1280);
  assert.equal(measure(300,prefs).right,300);
  assert.equal(measure(820,{...prefs,open:false}).center,580);
  assert.deepEqual(preferences({left:-1,right:NaN,open:'0'}),{left:200,right:328,open:false,collapsed:false});
});
test('C2 right separator direction, shift step, home and end', () => {
  assert.equal(adjust('right',500,820,'ArrowRight',false),492);
  assert.equal(adjust('right',500,820,'ArrowLeft',true),532);
  assert.equal(adjust('right',500,820,'End',false),820);
  assert.equal(adjust('right',500,820,'Home',false),320);
  assert.equal(adjust('left',210,320,'ArrowLeft',true),200);
});
test('C5 actual widths drive overflow and primary actions always stay reachable', () => {
  const controls = ['attach','permission','model','think','draft','undo','optimize','more','context','steer','queue','stop'];
  const items = controls.map(id=>({id,width:32}));
  assert.deepEqual(fitActions(items,428,4),[]);
  assert.deepEqual(fitActions(items,392,4),['undo']);
  assert.deepEqual(controls.filter(id=>!fitActions(items,140,4).includes(id)),['attach','permission','more','stop']);
  assert.deepEqual(fitActions([{id:'draft',width:44},{id:'send',width:44}],90,4),['draft']);
});
