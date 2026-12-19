/** Keep desktop diagnostics read-only even when a settings tab uses the JSON POST listing endpoint. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { requestRefusal } from '../../scripts/desktop-trial.mjs';

test('fresh views may read known settings collections only after subscription, without enabling mutations',()=>{
  const origin='http://127.0.0.1:41234';
  const path=origin+'/api/chat/settings-resources/';
  const base={method:'POST',url:path+'list',headers:{Origin:origin,Accept:'*/*','Content-Type':'application/json'},postData:'{"kind":"general"}'};
  /** Exercise the same path, body, frame and header checks as the private DevTools pipe. */
  const refusal=(changes={},type='XHR',enabled=true)=>{
    const req={...base,...changes};
    return requestRefusal(origin,new URL(req.url),req,type,enabled);
  };
  for (const kind of ['general','role','policy']) assert.equal(refusal({postData:JSON.stringify({kind})}),null);
  assert.ok(refusal({},'XHR',false));
  assert.ok(refusal({},'Document'));
  for(const url of [path+'list?q=1',path+'list#secret',path+'delete',path+'update',path+'create',path+'list/','https://example.invalid/api/chat/settings-resources/list'])assert.ok(refusal({url}));
  for(const postData of [undefined,'{}','{"kind":"usage"}','{"kind":"role","name":"hello"}','{"kind":"role","kind":"policy"}','{"kind":"general"}\n'])assert.ok(refusal({postData}));
  for(const extra of [{Origin:'http://127.0.0.1:4'},{'Content-Type':'text/plain'}, {Accept:'text/event-stream'}, {'Sec-Fetch-Mode':'navigate'}]){
    assert.ok(refusal({headers:{...base.headers,...extra}}));
  }
  assert.ok(refusal({url:origin+'/api/chat/events'}));
});
