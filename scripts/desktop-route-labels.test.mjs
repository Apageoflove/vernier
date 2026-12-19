import {test} from 'node:test';
import assert from 'node:assert/strict';
import {viewIssues} from './desktop-views.mjs';

test('inline model and effort require exactly one painted label each, no unrelated text',()=>{
  const box=(x,y,width,height)=>({x,y,width,height,hit:true});
  const buttons=['chip-model','thinking-menu','btn-composer-tools','chip-permission','ctx-ring','btn-send']
    .map((id,i)=>({...box(i*48,500,42,32),id,routeVisible:i<2,iconOnly:i>=2,han:i<2,labelled:true}));
  const view={width:1100,height:800,scrollWidth:1100,inlineRoutes:true,buttons,floating:[],
    composer:box(0,420,710,130),editor:box(10,430,500,58),bar:box(0,500,710,32),
    panelOpen:false,toggle:box(950,20,28,28),footer:box(0,730,240,70),badge:box(30,750,60,28)};
  assert.deepEqual(viewIssues(view),[]);
  for(const i of [0,1]){
    const copy=structuredClone(view);copy.buttons[i].routeVisible=false;
    assert.ok(viewIssues(copy).includes('route-label'));
    copy.buttons.splice(i,1);assert.ok(viewIssues(copy).includes('route-label'));
  }
  buttons[3].routeVisible=true;buttons[3].iconOnly=false;buttons[3].han=true;
  assert.ok(viewIssues(view).includes('not-icon-only'));
  assert.ok(viewIssues(view).includes('han-label'));
});
