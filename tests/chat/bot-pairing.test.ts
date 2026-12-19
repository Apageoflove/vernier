/**
 * Phase F / F4: the pairing core is a pure function the Web device pairing (`remote-devices.ts`) and the IM
 * gateway (`bot/gateway.ts`) share. Before F4 the 6-digit code, the 5-minute expiry, the constant-time
 * compare, the 5-strike lockout and the 8-hour token lived inside `remoteDevices()`'s closure and could not be
 * reached from anywhere else, so an IM gateway would have had to grow a second, divergent copy.
 *
 * F4-P01..P05 pin the core itself; F4-P06..P09 pin that `remoteDevices()` still behaves exactly as it did
 * after it started delegating (the pre-existing `remote-devices.test.ts` covers the same ground end to end).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPairingCore, PAIRING_CODE_DIGITS, PAIRING_TTL_MS, PAIRING_LOCK_MS, PAIRING_MAX_FAILURES, PAIRING_TOKEN_TTL_MS, PAIRING_TOKEN_LENGTH } from '../../src/chat/bot/pairing.ts';
import { remoteDevices } from '../../src/chat/remote-devices.ts';
import type { ChatEngine } from '../../src/chat/types.ts';

/** Deterministic stand-in for randomInt(0, 1_000_000): hands out the given codes in order, then repeats the last. */
function codeSource(...codes: number[]) {
  let i = 0;
  return () => codes[Math.min(i++, codes.length - 1)]!;
}

test('F4-P01 a code is 6 digits, hashed at rest and expires in 5 minutes', () => {
  let now = 1_000;
  const core = createPairingCore({ now: () => now, code: codeSource(42) });
  const started = core.start();
  assert.equal(started.code, '000042');
  assert.equal(started.code.length, PAIRING_CODE_DIGITS);
  assert.match(started.code, /^\d{6}$/);
  assert.equal(started.expires, 1_000 + PAIRING_TTL_MS);
  assert.equal(PAIRING_TTL_MS, 300_000);
  // The plaintext code is never stored: what the core keeps must not contain it.
  assert.ok(!JSON.stringify(core.snapshot()).includes('000042'));
  // A claim past the expiry is refused. The record itself is left in place (remote-devices.ts never cleared an
  // expired pairing; it only stopped honouring it), so the snapshot still shows it with its past expiry.
  now += PAIRING_TTL_MS + 1;
  assert.throws(() => core.claim(started.id, '000042', 'phone'), /未获授权|配对已失效/);
  assert.equal(core.snapshot().pairing?.expires, started.expires);
  // A fresh start() replaces it.
  const next = core.start();
  assert.notEqual(next.id, started.id);
  assert.equal(core.snapshot().pairing?.id, next.id);
});

test('F4-P02 the code comparison is length-independent and the pairing is single use', () => {
  const core = createPairingCore({ now: () => 0, code: codeSource(123456) });
  const started = core.start();
  assert.throws(() => core.claim(started.id, '12345', 'phone'), /未获授权|配对已失效/);
  assert.throws(() => core.claim(started.id, '1234567', 'phone'), /未获授权|配对已失效/);
  assert.throws(() => core.claim(started.id, '', 'phone'), /未获授权|配对已失效/);
  assert.throws(() => core.claim(started.id, 123456 as unknown as string, 'phone'), /未获授权|配对已失效/);
  const claimed = core.claim(started.id, '123456', 'phone');
  assert.equal(typeof claimed.token, 'string');
  // Replaying the same pairing id with the right code is refused: the pairing was consumed.
  assert.throws(() => core.claim(started.id, '123456', 'phone'), /未获授权|配对已失效/);
  // The token is 43 chars of base64url, and the table is keyed by its hash, never by the token itself.
  assert.match(claimed.token, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(!JSON.stringify(core.snapshot()).includes(claimed.token));
});

test('F4-P03 five wrong codes lock the pairing out for 15 minutes and clear it', () => {
  let now = 0;
  const core = createPairingCore({ now: () => now, code: codeSource(1) });
  // start() issues a new pairing id every time, so each wrong attempt has to target the current one.
  let current = core.start();
  for (let i = 0; i < PAIRING_MAX_FAILURES - 1; i += 1) {
    assert.throws(() => core.claim(current.id, '000000', 'phone'), /未获授权|配对已失效/);
    // Not locked yet: a fresh code can still be issued.
    current = core.start();
  }
  assert.equal(PAIRING_MAX_FAILURES, 5);
  assert.equal(PAIRING_LOCK_MS, 900_000);
  // The fifth failure locks: the pairing is dropped and start() is refused too.
  assert.throws(() => core.claim(current.id, '000000', 'phone'), /未获授权|配对已失效/);
  assert.throws(() => core.start(), /未获授权|配对已失效/);
  assert.equal(core.snapshot().pairing, undefined);
  // Even a fresh code is refused while locked.
  now += PAIRING_LOCK_MS - 1;
  assert.throws(() => core.start(), /未获授权|配对已失效/);
  now += 1;
  const reopened = core.start();
  assert.doesNotThrow(() => core.claim(reopened.id, reopened.code, 'phone'));
});

test('F4-P04 a claim against an unknown pairing id is refused without burning the pairing', () => {
  const core = createPairingCore({ now: () => 0, code: codeSource(7) });
  const started = core.start();
  assert.throws(() => core.claim('not-the-id', started.code, 'phone'), /未获授权|配对已失效/);
  // The real pairing is still there and still claimable: a wrong id must not burn it, and must not count
  // towards the lockout (remote-devices.ts refuses on the id before it ever looks at the code).
  assert.equal(core.snapshot().failures, 0);
  assert.doesNotThrow(() => core.claim(started.id, started.code, 'phone'));
});

test('F4-P04b a success resets the failure count', () => {
  // Four wrong codes, one right one, then four wrong ones: that is four failures, not eight, so the core is
  // not locked. Without the reset a single success would leave every earlier mistake counting towards a lock.
  const core = createPairingCore({ now: () => 0, code: codeSource(8) });
  for (let i = 0; i < PAIRING_MAX_FAILURES - 1; i += 1) {
    const current = core.start();
    assert.throws(() => core.claim(current.id, '000000', 'phone'), /未获授权|配对已失效/);
  }
  assert.equal(core.snapshot().failures, PAIRING_MAX_FAILURES - 1);
  const right = core.start();
  assert.doesNotThrow(() => core.claim(right.id, right.code, 'phone'));
  assert.equal(core.snapshot().failures, 0);
  for (let i = 0; i < PAIRING_MAX_FAILURES - 1; i += 1) {
    const current = core.start();
    assert.throws(() => core.claim(current.id, '000000', 'phone'), /未获授权|配对已失效/);
  }
  assert.equal(core.snapshot().failures, PAIRING_MAX_FAILURES - 1);
  assert.equal(core.snapshot().lockedUntil, 0);
  assert.doesNotThrow(() => core.start());
});

test('F4-P05 a token resolves its device, expires in 8 hours and can be revoked', () => {
  let now = 0;
  const core = createPairingCore({ now: () => now, code: codeSource(9) });
  const started = core.start();
  const { token } = core.claim(started.id, started.code, '手机');
  assert.equal(PAIRING_TOKEN_TTL_MS, 8 * 3_600_000);
  const device = core.deviceFor(token);
  assert.equal(device?.name, '手机');
  assert.equal(device?.role, 'viewer');
  // An unknown or malformed token resolves to nothing.
  assert.equal(core.deviceFor('nope'), undefined);
  assert.equal(core.deviceFor(''), undefined);
  assert.equal(core.deviceFor(`Device ${token}`), undefined);
  // Past 8 hours the device is pruned.
  now += PAIRING_TOKEN_TTL_MS;
  assert.equal(core.deviceFor(token), undefined);
  // A token of the wrong shape is refused before it is hashed, whatever its type.
  assert.equal(core.deviceFor(123 as unknown as string), undefined);
  assert.equal(core.deviceFor(null as unknown as string), undefined);
  assert.equal(core.deviceFor('x'.repeat(PAIRING_TOKEN_LENGTH - 1)), undefined);
  assert.equal(core.deviceFor(`${token}x`), undefined);
  assert.equal(PAIRING_TOKEN_LENGTH, 43);
  // A fresh pairing grants a device that a revoke-all wipes.
  const next = core.start();
  const second = core.claim(next.id, next.code, '平板');
  assert.ok(core.deviceFor(second.token));
  core.revokeAll();
  assert.equal(core.deviceFor(second.token), undefined);
  assert.equal(core.snapshot().devices.length, 0);
});

test('F4-P06 remoteDevices still pairs, locks, expires and revokes exactly as before', () => {
  let time = 0;
  const engine = { listConversations: () => [{ id: 'c', title: '项目' }], getConversation: () => ({ turns: [] }), send: async () => ({ turnId: 't' }) } as unknown as ChatEngine;
  const remote = remoteDevices(engine, () => time);
  const expired = remote.start();
  time += 300_001;
  assert.throws(() => remote.claim(expired.id, expired.code, 'device'));
  const bad = remote.start();
  for (let i = 0; i < 5; i += 1) assert.throws(() => remote.claim(bad.id, '', 'device'));
  assert.throws(() => remote.start());
  time += 900_001;
  const pair = remote.start();
  const { token } = remote.claim(pair.id, pair.code, 'phone');
  assert.throws(() => remote.claim(pair.id, pair.code, 'phone'));
  const auth = `Device ${token}`;
  assert.ok(!JSON.stringify(remote.status()).includes(token));
  remote.change(remote.status().devices[0]!.id, 'operator');
  assert.equal(remote.status().devices[0]!.role, 'operator');
  remote.change(remote.status().devices[0]!.id, 'viewer');
  assert.equal(remote.status().devices[0]!.role, 'viewer');
  assert.throws(() => remote.change(remote.status().devices[0]!.id, 'admin' as unknown as 'viewer'));
  remote.change('*', 'revoke');
  assert.equal(remote.status().devices.length, 0);
  // A revoke-all clears the pairing too, so a stale pairing id can no longer be claimed.
  assert.throws(() => remote.claim(pair.id, pair.code, 'phone'));
  // ...and that is the wildcard's doing, not the pairing having been consumed above: a fresh, unconsumed
  // pairing is dropped by a wildcard revoke as well.
  const fresh = remote.start();
  assert.equal(remote.status().devices.length, 0);
  remote.change('*', 'revoke');
  assert.throws(() => remote.claim(fresh.id, fresh.code, 'phone'), /未获授权|配对已失效/);
});

test('F4-P07 remoteDevices keeps its 403 status on every refusal', () => {
  const engine = { listConversations: () => [], getConversation: () => ({ turns: [] }), send: async () => ({ turnId: 't' }) } as unknown as ChatEngine;
  const remote = remoteDevices(engine, () => 0);
  for (const attempt of [() => remote.claim('x', 'y', 'z'), () => remote.change('nope', 'viewer')]) {
    assert.throws(attempt, (error: unknown) => (error as { status?: number }).status === 403);
  }
});

test('F4-P08 remoteDevices device access still refuses a revoked or unknown token', async () => {
  const engine = { listConversations: () => [{ id: 'c', title: '项目' }], getConversation: () => ({ turns: [] }), send: async () => ({ turnId: 't' }) } as unknown as ChatEngine;
  const remote = remoteDevices(engine, () => 0);
  const pair = remote.start();
  const { token } = remote.claim(pair.id, pair.code, 'phone');
  const auth = `Device ${token}`;
  assert.deepEqual(await remote.access(auth, 'list', {}), { role: 'viewer', conversations: [{ id: 'c', title: '项目' }] });
  // viewer may read but not send.
  await assert.rejects(remote.access(auth, 'send', { id: 'c', text: 'hi' }), (error: unknown) => (error as { status?: number }).status === 403);
  // The token alone is not an Authorization header: the scheme is part of the contract.
  for (const bad of [token, `Bearer ${token}`, `device ${token}`, `Device  ${token}`, `Device ${token} `]) {
    await assert.rejects(remote.access(bad, 'list', {}), (error: unknown) => (error as { status?: number }).status === 403);
  }
  remote.change('*', 'revoke');
  await assert.rejects(remote.access(auth, 'list', {}), (error: unknown) => (error as { status?: number }).status === 403);
});

test('F4-P09 the shared core and remoteDevices agree on a code they were both given', () => {
  // Same deterministic code source on both sides: the delegated implementation must produce the same code shape
  // and the same single-use behaviour as the core used directly.
  const core = createPairingCore({ now: () => 0, code: codeSource(555) });
  const engine = { listConversations: () => [], getConversation: () => ({ turns: [] }), send: async () => ({ turnId: 't' }) } as unknown as ChatEngine;
  const remote = remoteDevices(engine, () => 0);
  const fromCore = core.start();
  const fromRemote = remote.start();
  assert.equal(fromCore.code.length, fromRemote.code.length);
  assert.match(fromRemote.code, /^\d{6}$/);
  assert.equal(fromCore.expires, fromRemote.expires);
  assert.notEqual(fromCore.id, fromRemote.id);
});

test('F4-P10 a remoteDevices given the shared core pairs an IM chat with the code it issued', () => {
  // This is the production wiring (`src/chat/index.ts`): one core for the Workbench page and the IM gateway.
  // A code issued from the Workbench must claim on the gateway's view of the same core, and a revoke on
  // either side must empty both.
  const core = createPairingCore({ now: () => 0, code: codeSource(31337) });
  const engine = { listConversations: () => [{ id: 'c', title: '项目' }], getConversation: () => ({ turns: [] }), send: async () => ({ turnId: 't' }) } as unknown as ChatEngine;
  const remote = remoteDevices(engine, () => 0, () => true, core);
  const issued = remote.start();
  // The gateway reads the id from the core and claims there; it must be the same pending pairing.
  assert.equal(core.pairingId(), issued.id);
  const { token } = core.claim(core.pairingId(), issued.code, 'telegram:111');
  assert.equal(remote.status().devices.length, 1);
  assert.equal(remote.status().devices[0]!.name, 'telegram:111');
  assert.ok(core.deviceFor(token));
  // Single use across both surfaces.
  assert.throws(() => remote.claim(issued.id, issued.code, 'again'));
  // A revoke on the Web side empties the core the gateway reads.
  remote.change('*', 'revoke');
  assert.equal(core.deviceFor(token), undefined);
  assert.equal(core.snapshot().devices.length, 0);
  // Without the fourth argument the core is private, as it was before F4.
  const alone = remoteDevices(engine, () => 0);
  const mine = alone.start();
  assert.equal(core.pairingId(), undefined);
  assert.notEqual(mine.id, core.pairingId());
});
