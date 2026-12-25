/** Verify exact response-ID cost matching against the gateway's bounded usage schema. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gatewayCost } from '../../src/provider/magpie.ts';

test('matches every priced ID and ignores unrelated requests', async () => {
  const response = { rows: [
    { response_id: 'resp_a', cost: 0.004, priced: true },
    { response_id: 'resp_b', cost: 0.005, priced: true },
    { response_id: 'unrelated', cost: 100, priced: true },
  ] };
  const fetcher: typeof fetch = async (url, opts) => {
    assert.match(String(url), /^http:\/\/127\.0\.0\.1:3425\/v1\/magpie\/usage\/requests\?/);
    assert.equal(opts?.redirect, 'error');
    return Response.json(response);
  };
  assert.equal(await gatewayCost(['resp_a', 'resp_b'], { fetcher }), 0.009000000000000001);
  assert.equal(await gatewayCost(['resp_a', 'missing'], { fetcher }), null);
  assert.equal(await gatewayCost([], { fetcher }), null);
});

test('does not convert an unpriced or inaccessible row into a zero charge', async () => {
  const unpriced: typeof fetch = async () => Response.json({ rows: [{ response_id: 'resp_a', cost: 0, priced: false }] });
  const missing: typeof fetch = async () => new Response(null, { status: 404 });
  assert.equal(await gatewayCost(['resp_a'], { fetcher: unpriced }), null);
  assert.equal(await gatewayCost(['resp_a'], { fetcher: missing }), null);
});

test('chat receipts require unique successful matching model, counters and gateway price, independently of wire alias',async()=>{
  const expected={modelId:'local/sample',input:3,output:7,cacheRead:1,cacheWrite:0,reasoningTokens:5,tokensReported:true};
  const row={response_id:'r1',req:expected.modelId,agent:'pi',served:'bare-name',status:200,upstream_status:200,
    in:3,out:7,cache_read:1,cache_write:0,reasoning:5,priced:true,cost:.004};
  const lookup=(rows:unknown[],data=expected)=>gatewayCost(['r1'],{expected:data,fetcher:async()=>Response.json({rows})});
  assert.equal(await lookup([row]),.004);
  assert.equal(await lookup([row,row]),null);
  assert.equal(await lookup([row],{...expected,tokensReported:false}),null);
  for(const invalid of [{served:''},{agent:'other'},{req:'other'},{in:4},{out:9},{reasoning:11},{cache_write:1},
      {cache_read:2},{status:402},{upstream_status:429},{cost:-1},{priced:false},{response_id:'r2'}]){
    assert.equal(await lookup([{...row,...invalid}]),null,JSON.stringify(invalid));
  }
});
