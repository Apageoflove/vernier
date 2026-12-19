/**
 * Phase F / F4: the pairing core, as pure functions, shared by the Web device pairing
 * (`src/chat/remote-devices.ts`) and the IM gateway (`src/chat/bot/gateway.ts`).
 *
 * Why this module exists
 * ----------------------
 * Before F4 the 6-digit code, the 5-minute expiry, the constant-time compare, the 5-strike lockout and the
 * 8-hour token all lived inside `remoteDevices()`'s closure. Nothing outside that closure could reuse them,
 * so an IM gateway would have had to grow a second, divergent copy of the same security decisions. This module
 * is that one copy: `remoteDevices()` now delegates to it, and the gateway uses it directly.
 *
 * What is deliberately NOT here
 * -----------------------------
 * No role checks, no conversation access checks and no action routing: those stay where they were, in
 * `remoteDevices().access()` and in the gateway. This module only answers "is this code the right code, is it
 * still valid, and which device does this token belong to".
 */
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';

/** Digits in a pairing code. */
export const PAIRING_CODE_DIGITS = 6;
/** A pairing code is valid for 5 minutes. */
export const PAIRING_TTL_MS = 5 * 60 * 1000;
/** Wrong codes tolerated before the pairing is locked. */
export const PAIRING_MAX_FAILURES = 5;
/** How long the pairing stays locked after too many wrong codes. */
export const PAIRING_LOCK_MS = 15 * 60 * 1000;
/** A device token is valid for 8 hours. */
export const PAIRING_TOKEN_TTL_MS = 8 * 3_600_000;
/** Length of a device token in base64url characters (32 random bytes). */
export const PAIRING_TOKEN_LENGTH = 43;

export type PairingRole = 'viewer' | 'operator';

export type PairingDevice = { id: string; name: string; role: PairingRole; expires: number; lastSeen: number };

export type PairingStarted = { id: string; code: string; expires: number };

/** Everything the core holds, with every secret hashed. Safe to log or snapshot. */
export type PairingSnapshot = {
  pairing?: { id: string; expires: number };
  failures: number;
  lockedUntil: number;
  devices: PairingDevice[];
};

export type PairingCore = {
  /** Issue a pairing code. Refused while locked. */
  start(): PairingStarted;
  /** Exchange a code for a device token. A wrong code counts towards the lockout; a wrong id does not. */
  claim(id: unknown, code: unknown, name: unknown): { token: string };
  /** The pending pairing's id, or undefined when there is no pairing. */
  pairingId(): string | undefined;
  /** The device a token belongs to, or undefined when unknown, malformed or expired. */
  deviceFor(token: unknown): PairingDevice | undefined;
  /** Change one device's role, or revoke it. Refuses an unknown id or an unknown role. */
  change(id: unknown, role: unknown): void;
  /** Drop the pending pairing and every device. */
  revokeAll(): void;
  snapshot(): PairingSnapshot;
};

export type PairingCoreOptions = {
  now?: () => number;
  /** Source of the numeric code, in [0, 10^PAIRING_CODE_DIGITS). Injectable so a test can pin it. */
  code?: () => number;
};

const sha256 = (value: string) => createHash('sha256').update(value).digest();

/** The refusal every failed pairing attempt gets. Deliberately one message: it must not say which part was wrong. */
function denied(): never {
  throw Object.assign(new Error('设备未获授权或配对已失效'), { status: 403 });
}

export function createPairingCore(options: PairingCoreOptions = {}): PairingCore {
  const now = options.now ?? Date.now;
  const nextCode = options.code ?? (() => randomInt(0, 10 ** PAIRING_CODE_DIGITS));
  let pairing: { id: string; code: Buffer; expires: number } | undefined;
  let failures = 0;
  let lockedUntil = 0;
  /** Keyed by the token's hash, never by the token itself. */
  const devices = new Map<string, PairingDevice>();

  function prune(): void {
    const at = now();
    for (const [key, device] of devices) if (device.expires <= at) devices.delete(key);
  }

  function start(): PairingStarted {
    if (now() < lockedUntil) return denied();
    const code = String(nextCode()).padStart(PAIRING_CODE_DIGITS, '0');
    pairing = { id: randomUUID(), code: sha256(code), expires: now() + PAIRING_TTL_MS };
    return { id: pairing.id, code, expires: pairing.expires };
  }

  /**
   * The pairing id for the pending code, or undefined. An IM chat has no link to carry the id, so the gateway
   * asks for it here rather than skipping the check: `claim` then still refuses an id that is not the current one.
   */
  function pairingId(): string | undefined {
    return pairing?.id;
  }

  function claim(id: unknown, code: unknown, name: unknown): { token: string } {
    // An unknown or expired pairing is refused before the code is looked at, so a wrong id neither burns the
    // pairing nor counts towards the lockout.
    if (!pairing || pairing.expires <= now() || now() < lockedUntil || id !== pairing.id) return denied();
    return claimCode(code, name);
  }

  function claimCode(code: unknown, name: unknown): { token: string } {
    if (typeof code !== 'string' || !timingSafeEqual(sha256(code), pairing!.code)) {
      failures += 1;
      if (failures >= PAIRING_MAX_FAILURES) {
        lockedUntil = now() + PAIRING_LOCK_MS;
        pairing = undefined;
        failures = 0;
      }
      return denied();
    }
    const token = randomBytes(32).toString('base64url');
    devices.set(sha256(token).toString('hex'), {
      id: randomUUID(),
      name: String(name || '远程设备').slice(0, 80),
      role: 'viewer',
      expires: now() + PAIRING_TOKEN_TTL_MS,
      lastSeen: now(),
    });
    pairing = undefined;
    failures = 0;
    return { token };
  }

  function deviceFor(token: unknown): PairingDevice | undefined {
    prune();
    if (typeof token !== 'string' || token.length !== PAIRING_TOKEN_LENGTH) return undefined;
    return devices.get(sha256(token).toString('hex'));
  }

  function change(id: unknown, role: unknown): void {
    if (id === '*' && role === 'revoke') {
      pairing = undefined;
      devices.clear();
      return;
    }
    for (const [key, device] of devices) {
      if (device.id !== id) continue;
      if (role === 'revoke') devices.delete(key);
      else if (role === 'viewer' || role === 'operator') device.role = role;
      else return denied();
      return;
    }
    return denied();
  }

  function revokeAll(): void {
    pairing = undefined;
    devices.clear();
  }

  function snapshot(): PairingSnapshot {
    prune();
    return {
      ...(pairing ? { pairing: { id: pairing.id, expires: pairing.expires } } : {}),
      failures,
      lockedUntil,
      devices: [...devices.values()].map((device) => ({ ...device })),
    };
  }

  return { start, pairingId, claim, deviceFor, change, revokeAll, snapshot };
}
