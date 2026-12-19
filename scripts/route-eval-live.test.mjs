/** Exercise the actual live adapter with a local provider double and isolated candidate runner port. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { tmpRoot } from '../tests/helpers/platform.ts';
import { createMagpieRouteAdapter } from './route-eval-live.mjs';
import { verifyPinnedModel, verifyRequest } from './route-eval.mjs';

const modelId = 'test-provider/approved-model';
const scenario = { id: 'fixture', spec: 'make the result pass', files: ['source.ts'],
  verify: { command: ['node', '--test', 'test.test.ts'] } };
const usage = { prompt_tokens: 20, completion_tokens: 5 };

test('legacy adapters require an injected replay transport and never produce paired evidence', async () => {
  const ports = { resolveRoute: () => null, lookupUsage: () => null, runTests: () => '' };
  for (const fetcher of [undefined, globalThis.fetch]) {
    assert.throws(() => createMagpieRouteAdapter({ ...ports, fetcher }), /回放/);
  }
  const replay = createMagpieRouteAdapter({ ...ports, fetcher: async () => Response.json({
    id: 'legacy', choices: [{ message: { role: 'assistant', content: 'text' } }],
  }) });
  const cell = await replay({ scenario, mode: 'single', modelId, gate: {
    beforeSend: () => ({ ok: true }), afterResponse: () => ({ ok: true }),
  } });
  assert.equal(cell.source, 'legacy-replay');
  assert.equal(cell.evidenceValid, false);
  let sends = 0;
  const scoring = await replay({ scenario, mode: 'single', modelId, cell: { id: 'fixture:single:1' },
    gate: { beforeSend: () => { sends++; return { ok: true }; }, afterResponse: () => ({ ok: true }) } });
  assert.equal(scoring.stop?.reason, 'legacy-replay-only');
  assert.equal(sends, 0);
});

test('ledger uncached input plus cache reads and fills must match the wire exactly', async () => {
  for (const [read, fill, input, valid] of [[1536, 0, 1997, true], [96, 12, 569, true],
    [1536, 0, 461, false], [-1, 1, 461, false], ['0', 0, 461, false]]) {
    let observation;
    const adapter = createMagpieRouteAdapter({
      requireSubscription: true, resolveRoute: async () => null, runTests: async () => assert.fail('unexpected tool'),
      lookupUsage: async id => ({ response_id: id, provider: 'test-provider', served: 'approved-model', req: modelId,
        priced: true, cost: 0.000088158, access: 'subscription', credits: 0, in: 461, out: 24, cache_read: read, cache_write: fill }),
      fetcher: async () => Response.json({ id: 'cached', model: 'approved-model',
        usage: { prompt_tokens: input, completion_tokens: 24 },
        choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }] }),
    });
    const result = await adapter({ scenario, mode: 'single', modelId, attemptId: 'cached', gate: {
      beforeSend: () => ({ ok: true, requestAttemptId: 't' }),
      afterResponse: (_id, obs) => { observation = obs; return verifyRequest(obs, modelId); },
    } });
    assert.equal(!result.stop, valid);
    if (valid) assert.equal(observation.inputTokens, input);
  }
});

test('a zero numeric rate alone does not assert that a model is free', () => {
  for (const free of [false, undefined]) {
    assert.equal(verifyPinnedModel([{ id: modelId, rate: 0, tool_call: true, free }], modelId).ok, false);
  }
});

test('subscription estimates stay visible while nonzero or missing credits stop real tool execution', async () => {
  for (const [access, credits, permitted] of [
    ['subscription', 0, true], ['subscription', 0.1, false], ['subscription', undefined, false],
    ['subscription', null, false], ['subscription', '0', false], ['api-key', 0, false],
  ]) {
    let observation;
    const adapter = createMagpieRouteAdapter({
      requireSubscription: true,
      resolveRoute: async () => null, runTests: async () => assert.fail('unexpected tool'),
      lookupUsage: async id => ({ response_id: id, provider: 'test-provider', served: 'approved-model', req: modelId,
        priced: true, cost: 0.0001374, access, credits, in: 20, out: 5 }),
      fetcher: async () => Response.json({ id: 'matched', model: 'approved-model', usage,
        choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }] }),
    });
    const result = await adapter({ scenario, mode: 'single', modelId, attemptId: 'subscription-test', gate: {
      beforeSend: () => ({ ok: true, requestAttemptId: 'ticket' }),
      afterResponse: (_id, obs) => {
        observation = obs;
        return obs.stop ? { ok: false, ...obs.stop } : verifyRequest(obs, modelId);
      },
    } });
    assert.equal(!result.stop, permitted, String(access) + ':' + String(credits));
    if (permitted) {
      assert.equal(observation.estimatedUSD, 0.0001374);
      assert.equal(observation.subscriptionCredits, 0);
    }
  }
});
const write = (path, content) => ({ id: path, type: 'function',
  function: { name: 'write_file', arguments: JSON.stringify({ path, content }) } });

test('only paid-metered matches may run tools and only candidate paths are writable', async t => {
  const sandbox = fs.mkdtempSync(join(tmpRoot, 'route-live-adapter-'));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
  const received = [];
  const gate = {
    beforeSend(input) { assert.equal(input.modelId, modelId); assert.ok(input.tokenCeiling > 25); return { ok: true, requestAttemptId: 'ticket' }; },
    afterResponse(ticket, obs) { assert.equal(ticket, 'ticket'); received.push(obs); return { ok: true }; },
  };
  let request = 0;
  const adapter = createMagpieRouteAdapter({
    resolveRoute: async () => ({ expert: null }), runTests: async () => 'one passed',
    lookupUsage: async id => ({ response_id: id, provider: 'test-provider', served: 'approved-model', req: modelId,
      priced: true, cost: 0, in: 20, out: 5 }),
    fetcher: async (_url, init) => {
      const body = JSON.parse(init.body);
      assert.equal(body.model, modelId);
      const message = ++request === 1 ? { role: 'assistant', tool_calls: [
        write('source.ts', 'export const value = 1;'), write('../outside.ts', 'invalid'),
      ] } : { role: 'assistant', content: 'done' };
      return Response.json({ id: `response-${request}`, model: 'approved-model', usage,
        choices: [{ message, finish_reason: request === 1 ? 'tool_calls' : 'stop' }] });
    },
  });
  await adapter({ scenario, mode: 'single', modelId, sandbox, attemptId: 'fixture-attempt', gate });
  assert.equal(fs.readFileSync(join(sandbox, 'source.ts'), 'utf8'), 'export const value = 1;');
  assert.deepEqual(fs.readdirSync(sandbox), ['source.ts']);
  assert.equal(received.length, 2);
  assert.ok(received.every(obs => obs.actualModel === modelId && obs.metered && obs.costUSD === 0));
});

test('429 settles the admitted request and stops without further calls', async t => {
  const sandbox = fs.mkdtempSync(join(tmpRoot, 'route-live-limited-'));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
  let calls = 0;
  const adapter = createMagpieRouteAdapter({
    resolveRoute: async () => ({ expert: null }), runTests: async () => assert.fail('unexpected candidate execution'),
    lookupUsage: async () => assert.fail('unexpected billing read'),
    fetcher: async () => { calls++; return new Response('', { status: 429 }); },
  });
  const outcome = await adapter({ scenario, mode: 'single', modelId, sandbox, attemptId: 'fixture-limited', gate: {
    beforeSend: () => ({ ok: true, requestAttemptId: 'ticket' }),
    afterResponse: (_id, obs) => ({ ok: false, reason: obs.httpStatus === 429 ? 'rate-limited' : 'unexpected' }),
  } });
  assert.equal(calls, 1);
  assert.equal(outcome.stop.reason, 'rate-limited');
});

test('a declared fixed test path is writable and the test tool uses its unchanged scenario', async t => {
  const sandbox = fs.mkdtempSync(join(tmpRoot, 'route-live-fixed-test-'));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
  const fixedScenario = { ...scenario, candidateFiles: ['source.ts', 'test.test.ts'] };
  let sent = 0;
  const adapter = createMagpieRouteAdapter({
    resolveRoute: async () => ({ expert: 'test-writer', body: 'Write a regression test.' }),
    runTests: async input => {
      assert.equal(input.scenario, fixedScenario);
      assert.equal(input.sandbox, sandbox);
      return fs.readFileSync(join(input.sandbox, 'test.test.ts'), 'utf8');
    },
    lookupUsage: async id => ({ response_id: id, provider: 'test-provider', served: 'approved-model', req: modelId,
      priced: true, cost: 0, in: 20, out: 5 }),
    fetcher: async (_url, init) => {
      const body = JSON.parse(init.body);
      sent++;
      if (sent === 1) assert.match(body.messages[0].content, /Write a regression test/);
      if (sent === 2) assert.equal(body.messages.at(-1).content, 'verified candidate');
      if (sent === 3) assert.equal(body.tools, undefined);
      return Response.json({ id: 'response-' + sent, model: 'approved-model', usage, choices: [{
        finish_reason: sent === 1 ? 'tool_calls' : 'stop',
        message: { role: 'assistant', content: 'done', ...(sent === 1 ? { tool_calls: [
          write('test.test.ts', 'verified candidate'),
          { id: 'run', type: 'function', function: { name: 'run_tests', arguments: '{}' } },
        ] } : {}) },
      }] });
    },
  });
  const observed = [];
  const result = await adapter({ scenario: fixedScenario, mode: 'manual', modelId, sandbox, attemptId: 'test-tool', gate: {
    beforeSend: () => ({ ok: true, requestAttemptId: 'ticket' }),
    afterResponse: (_id, obs) => { observed.push(obs); return { ok: true }; },
  } });
  assert.equal(result.expert, 'test-writer');
  assert.equal(sent, 3);
  assert.deepEqual(observed.map(obs => [obs.stage, obs.parentRequestId]), [
    ['child', undefined], ['child', 'response-1'], ['main', 'response-2'],
  ]);
});

test('an upstream retry stops before a model tool can write', async t => {
  const sandbox = fs.mkdtempSync(join(tmpRoot, 'route-live-upstream-retry-'));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
  let sent = 0;
  const adapter = createMagpieRouteAdapter({
    resolveRoute: async () => null,
    runTests: async () => 'unused',
    lookupUsage: async id => ({ response_id: id, provider: 'test-provider', served: 'approved-model', req: modelId,
      priced: true, cost: 0, in: 20, out: 5, retried: true }),
    fetcher: async () => {
      sent++;
      return Response.json({ id: 'retry-response', model: 'approved-model', usage, choices: [{
        finish_reason: 'tool_calls', message: { role: 'assistant', tool_calls: [write('source.ts', 'unexpected')] },
      }] });
    },
  });
  const result = await adapter({ scenario, mode: 'single', modelId, sandbox, attemptId: 'retry', gate: {
    beforeSend: () => ({ ok: true, requestAttemptId: 'ticket' }),
    afterResponse: (_id, obs) => obs.stop ? { ok: false, ...obs.stop } : { ok: true },
  } });
  assert.equal(result.stop?.reason, 'gateway-retry');
  assert.equal(sent, 1);
  assert.deepEqual(fs.readdirSync(sandbox), []);
});
