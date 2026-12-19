// The offline transport exercises loss of acknowledgement, refusal, cancellation and recovery.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir as systemTemp } from 'node:os';
/** Keep native test scratch on E: even when the enclosing suite defaults to another drive. */
const tmpdir = () => /^e:[\\/]/i.test(systemTemp()) ? systemTemp() : 'E:/agent/codex/tmp/trutina-media';
import { createOrchestralProvider, obtainClip, type OrchestralTransport } from '../../src/plugins/orchestral-provider.ts';

const input = { jobId: 'job', modelId: 'local/offline', id: 'a', prompt: 'cloud', seconds: 1, requestId: '1'.repeat(64) };

/** Close the actual connection every time to force disk-backed recovery. */
function fixture(transport: OrchestralTransport, key = 'test_only_credential', modelId = input.modelId) {
  const path = join(mkdtempSync(join(tmpdir(), 'orchestral-provider-')), 'provider.sqlite');
  const provider = createOrchestralProvider({ modelId, readKey: () => key, transport });
  return async (signal = new AbortController().signal) => {
    const db = new DatabaseSync(path);
    try { return await obtainClip(db, input, provider, signal); }
    finally { db.close(); }
  };
}

test('missing credentials, mismatched channel, quota and stale price stop before submitting', async () => {
  let sends = 0;
  const unexpected: OrchestralTransport = async () => { sends++; throw Error('unexpected'); };
  await assert.rejects(fixture(unexpected, '')(), /missing_key/);
  await assert.rejects(fixture(unexpected, 'x', 'local/other')(), /missing_video_model/);
  for (const code of ['quota_exceeded', 'quote_changed'] as const) {
    const provider = createOrchestralProvider({ modelId: input.modelId, readKey: () => 'test',
      authorize: async () => code, transport: unexpected });
    const db = new DatabaseSync(':memory:');
    try { await assert.rejects(obtainClip(db, input, provider, new AbortController().signal), new RegExp(code)); }
    finally { db.close(); }
  }
  assert.equal(sends, 0);
});

test('lost initial receipt stays ambiguous after reopening and never resubmits or leaks key', async () => {
  let calls = 0;
  const request = fixture(async (_req, secret) => { calls++; throw Error(secret); });
  for (let n = 0; n < 2; n++) await assert.rejects(request(), { message: 'reconciliation_required' });
  assert.equal(calls, 1);
});

test('only proven non-billable 429 is a refusal and duplicate submission remains blocked', async () => {
  let calls = 0;
  const request = fixture(async () => { calls++; return { state: 'rejected', code: 'rate_limited' }; });
  for (let n = 0; n < 2; n++) await assert.rejects(request(), { message: 'rate_limited' });
  assert.equal(calls, 1);
});

test('known task survives disconnect and only poll/download may run on resume', async () => {
  const events: string[] = [];
  const request = fixture(async (req, key) => {
    events.push(req.op);
    assert.equal(key, 'test_only_credential');
    if (req.op === 'submit') return { state: 'accepted', taskId: 't' };
    if (events.length === 2) throw Error('offline');
    assert.equal(req.taskId, 't');
    return req.op === 'poll' ? { state: 'done' } : { state: 'downloaded', bytes: Buffer.from('data') };
  });
  await assert.rejects(request(), /reconciliation_required/);
  assert.equal((await request()).bytes.toString(), 'data');
  assert.deepEqual(events, ['submit', 'poll', 'poll', 'download']);
});

test('cancel asks the provider and polls for finality even when the cancel reply is lost', async () => {
  for (const confirmed of [false, true]) {
    const ctrl = new AbortController();
    const events: string[] = [];
    const request = fixture(async req => {
      events.push(req.op);
      if (req.op === 'submit') { ctrl.abort(); return { state: 'accepted', taskId: 't' }; }
      if (req.op === 'cancel') throw Error('offline');
      return confirmed ? { state: 'cancelled' } : { state: 'pending' };
    });
    await assert.rejects(request(ctrl.signal), confirmed ? /cancelled/ : /reconciliation_required/);
    assert.deepEqual(events, ['submit', 'cancel', 'poll']);
  }
});

test('the connector rejects an echoed credential before writing a task identifier', async () => {
  let calls = 0;
  const request = fixture(async (_req, secret) => { calls++; return { state: 'accepted', taskId: secret }; });
  await assert.rejects(request(), /reconciliation_required/);
  assert.equal(calls, 1);
});

test('a completion winning the cancellation race is never reported as an unbilled cancellation', async () => {
  const ctrl = new AbortController();
  const sent: string[] = [];
  const request = fixture(async req => {
    sent.push(req.op);
    if (req.op === 'submit') { ctrl.abort(); return { state: 'accepted', taskId: 't' }; }
    if (req.op === 'download') return { state: 'downloaded', bytes: Buffer.from('paid') };
    return { state: 'done' };
  });
  await assert.rejects(request(ctrl.signal), /completed_after_cancel/);
  assert.equal((await request()).bytes.toString(), 'paid');
  assert.deepEqual(sent, ['submit', 'cancel', 'poll', 'download']);
});
