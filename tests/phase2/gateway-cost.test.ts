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
