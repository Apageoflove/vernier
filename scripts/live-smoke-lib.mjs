/**
 * Phase E / E1 — the pure decision behind the live-smoke gate's local check.
 *
 * Synthetic paths exercise invalid reports without directing any real child at them.
 */
import { posix, win32 } from 'node:path';

export const CHILD_TEMP_KEYS = Object.freeze(['TEMP', 'TMP', 'TMPDIR']);

/**
 * Normalize an absolute local temp path for comparison and refuse Windows system volumes.
 * @param {unknown} value
 * @param {{ windows: boolean, systemDrive?: string }} policy
 */
export function tempPathKey(value, { windows, systemDrive = 'C:' }) {
  if (typeof value !== 'string' || /[\x00-\x1f]/u.test(value)) return null;
  if (!windows) return posix.isAbsolute(value) ? posix.resolve(value) : null;
  if (!/^[A-Za-z]:[\\/]/u.test(value) || /[<>:"|?*]/u.test(value.slice(2))) return null;
  const normalized = win32.resolve(value).toLowerCase();
  const drive = normalized.slice(0, 2);
  return drive === 'c:' || drive === systemDrive.trim().slice(0, 2).toLowerCase() ? null : normalized;
}

/**
 * Check each reported variable against its explicit setting or the verified application scratch path.
 * @param {Partial<Record<string, string>>} reported
 * @param {Partial<Record<string, string>>} configured
 * @param {{ windows: boolean, systemDrive?: string, fallback?: string }} options
 * @returns {{ ok: boolean, reason: string, bad: string[] }}
 */
export function childTempVerdict(reported, configured, options) {
  const bad = [];
  for (const key of CHILD_TEMP_KEYS) {
    const actual = reported?.[key];
    const expected = configured[key] ?? options.fallback;
    const actualKey = tempPathKey(actual, options);
    const expectedKey = tempPathKey(expected, options);
    if (actual === undefined || actual === '') {
      bad.push(`${key} 未报告`);
    } else if (!actualKey) {
      bad.push(`${key} 报告的路径无效或位于系统盘（${actual}）`);
    } else if (!expectedKey) {
      bad.push(`${key} 缺少有效的非系统盘配置（${expected ?? '未设置'}）`);
    } else if (actualKey !== expectedKey) {
      bad.push(`${key} 应为 ${expected}，实际为 ${actual}`);
    }
  }
  return bad.length
    ? { ok: false, reason: bad.join('，'), bad }
    : { ok: true, reason: '子进程 TEMP、TMP 和 TMPDIR 均与预期路径一致', bad };
}

/**
 * The cost a live file reports. A file must print a `cost_usd=<number>` line (the last one wins if it
 * prints several). Anything else is `null`: an unknown spend is never treated as zero.
 * @param {string} stdout
 * @returns {number | null}
 */
export function reportedCost(stdout) {
  const matches = [...String(stdout).matchAll(/cost_usd\s*=\s*([0-9]+(?:\.[0-9]+)?)/g)];
  if (!matches.length) return null;
  const value = Number(matches[matches.length - 1][1]);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Dollars as integer cents. Costs are summed as integers: 0.2 + 0.3 + 0.1 is 0.6000000000000001 in
 * binary floating point, which would make a $0.6 ceiling pass by a hair, or 0.30000000000000004 fail to
 * reach it. A budget is decided in cents, not in doubles.
 * @param {number} usd
 * @returns {number}
 */
export function cents(usd) {
  return Math.round(usd * 100);
}

/**
 * Whether the gate may start the next live file.
 *   - an unknown running total is never allowed to continue: the ceiling cannot be honoured on a number
 *     nobody knows (stop, exit 4);
 *   - a running total that has reached the ceiling stops (exit 2);
 *   - a known total below the ceiling may continue.
 * @param {{ spent: number | null, ceiling: number }} state  dollars; summed by the caller in cents
 * @returns {{ ok: boolean, exitCode?: 2 | 4, reason?: string }}
 */
export function mayContinue(state) {
  if (state.spent === null) return { ok: false, exitCode: 4, reason: '累计费用含 unknown，不能确认仍在 --max-cost-usd 之内' };
  if (cents(state.spent) >= cents(state.ceiling)) return { ok: false, exitCode: 2, reason: `累计费用 $${state.spent} 已达上限 $${state.ceiling}` };
  return { ok: true };
}
