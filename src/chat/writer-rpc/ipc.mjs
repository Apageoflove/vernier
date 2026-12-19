import { createHash } from 'node:crypto';

export const VERSION = 1;
export const MAX_FRAME_BYTES = 1024 * 1024;
export const MAX_PENDING = 32;
export const TOOL_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
export const ERROR = error => String(error?.message ?? error).slice(0, 2048);

function serialize(value) {
  return JSON.stringify(value, (_, item) => {
    if (typeof item === 'function' || typeof item === 'symbol' || typeof item === 'bigint' ||
        (typeof item === 'number' && !Number.isFinite(item))) throw new Error('Value is not JSON data');
    return item;
  });
}

export function fingerprint(value) {
  return createHash('sha256').update(serialize(value)).digest('hex');
}

export function encode(type, data = {}) {
  const wire = serialize({ ...data, type, version: VERSION });
  checkWire(wire);
  return wire;
}

export function decode(wire) {
  checkWire(wire);
  const frame = JSON.parse(wire);
  if (frame?.version !== VERSION || typeof frame.type !== 'string') throw new Error('Invalid writer frame');
  return frame;
}

function checkWire(wire) {
  if (typeof wire !== 'string' || Buffer.byteLength(wire) > MAX_FRAME_BYTES) {
    throw new Error('Writer IPC frame exceeds 1 MiB or is not a JSON string');
  }
}

export function send(channel, type, data) {
  const wire = encode(type, data);
  if (!channel.connected) throw new Error('Writer IPC disconnected');
  return new Promise((resolve, reject) => {
    channel.send(wire, error => error ? reject(error) : resolve());
  });
}