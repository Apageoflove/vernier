// Offline Pipe policy, host-owned regular files, and strict MCP geometry evidence.
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export type ScultaUnit = 'm' | 'cm' | 'mm' | 'um' | 'in' | 'ft';

/** Fingerprint each immutable input, observation and artifact. */
export function digest(bytes: string | Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Never forward paths or let Pipe override host-owned transaction and unit controls. */
export function pipeSource(script: string, unit: ScultaUnit): string {
  if (typeof unit !== 'string' || !['m', 'cm', 'mm', 'um', 'in', 'ft'].includes(unit)) throw Error('invalid_unit');
  // The official MCP preloader scans raw text, including comments, before parsing Pipe.
  // Match its ASCII word boundaries too: Unicode case folding changes the boundary after K.
  if (typeof script !== 'string' || !script.trim() || Buffer.byteLength(script) > 65536
    || /[\ud800-\udfff\0-\x08\x0b\x0c\x0e-\x1f]/u.test(script)
    || /\b(?:load|import|units?|checkpoint|rollback|undo|reset)\b|\.blend|:\/\//i.test(script))
    throw Error('unsafe_script');
  return 'units("' + unit + '")\n' + script;
}

/** Require an existing canonical local directory; reject aliases before following a descendant. */
export function safeDirectory(path: string, tool = false) {
  try {
    if (typeof path !== 'string' || !(tool ? /^[ef]:[\\/]/i : /^e:[\\/]/i).test(path)
      || path.slice(3).split(/[\\/]/).some(p => !p || /[:*?"<>|\x00-\x1f]|[. ]$/u.test(p))) throw Error();
    const root = resolve(path);
    for (let p = root; p !== dirname(p); p = dirname(p)) {
      if (!lstatSync(p).isDirectory()) throw Error();
    }
    if (realpathSync.native(root).toLowerCase() !== root.toLowerCase()) throw Error();
    return root;
  } catch { throw Error('unsafe_root'); }
}

/** Avoid trusting a linked, oversized or swapped file between path validation and hashing. */
export function regular(path: string, maxBytes: number, tool = false): Buffer {
  safeDirectory(dirname(path), tool);
  const entry = lstatSync(path);
  if (!entry.isFile() || entry.nlink !== 1 || entry.size < 1 || entry.size > maxBytes ||
    realpathSync.native(path).toLowerCase() !== resolve(path).toLowerCase()) throw Error('unsafe_file');
  const fd = openSync(path, 'r');
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== entry.size || stat.ino !== entry.ino || stat.dev !== entry.dev)
      throw Error('unsafe_file');
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

/** Reject warnings and approximate results even when the server returns isError=false. */
export function rejectDiagnostic(text: string) {
  if (/boolean_approximate|shifted tool|approximate boolean/iu.test(text)) throw Error('boolean_approximate');
  if (/\b(?:WARN(?:ING)?|ERR(?:OR)?|NaN|Infinity|BAD)\b/iu.test(text)) throw Error('geometry_rejected');
}

/** Accept only the pinned engine's healthy scene and exact zero-findings response. */
export function checkGeometry(text: string, lint: string, unit: ScultaUnit, exported: boolean) {
  rejectDiagnostic(text);
  if (lint.trim() !== 'OK lint: 0 findings') throw Error('lint_rejected');
  const header = /^OK \[[\d.]+ms\] parts=(\d+)(?: unit=(\w+))?\n/u.exec(text);
  const parts = [...text.matchAll(/^- [^:\n]+: V=(\d+) F=(\d+) WT=ok NM=0 B=0 .*?vol=([^\s]+) /gmu)];
  if (!header || (header[2] ?? 'm') !== unit || !parts.length || parts.length > 128 || parts.length !== Number(header[1])
    || parts.some(p => Number(p[1]) < 4 || Number(p[2]) < 4 || !(Number(p[3]) > 0) || !Number.isFinite(Number(p[3])))
    || parts.reduce((n, p) => n + Number(p[1]), 0) > 250000) throw Error('geometry_rejected');
  const sync = /\nsync: rev=r(\d+) render=(\S+) export=(\S+)$/u.exec(text);
  if (!sync || !Number(sync[1]) || (exported && (sync[2] !== 'r' + sync[1] + '(ok)' || sync[3] !== sync[2])))
    throw Error('stale_export');
  return Number(sync[1]);
}
