/** Platform facts shared by tests: scratch directory and skip reasons for Windows-only behavior. */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import type { TestContext } from 'node:test';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { dataRoot } from '../../src/platform.ts';

export const isWindows = process.platform === 'win32';
// An unconfigured Windows test would resolve its scratch path in the installed profile.
if (isWindows && !process.env.HARNESS_DATA_ROOT?.trim()) {
  throw new Error('Windows test fixtures require HARNESS_DATA_ROOT. Set HARNESS_DATA_ROOT and TEMP/TMP/TMPDIR to directories on an authorized non-system drive.');
}

/** Fixture scratch root below the data root, never inside a protected root. */
export const tmpRoot = process.env.HARNESS_TEST_TMP || join(dataRoot(), 'tmp');
/* CLI fixtures run the real backend, which refuses runtimes outside the data root; fail once, clearly, instead of per test. */
if (process.env.HARNESS_TEST_TMP && process.env.HARNESS_DATA_ROOT) {
  const fold = (p: string) => (isWindows ? resolve(p).toLowerCase() : resolve(p));
  const rel = relative(fold(dataRoot()), fold(tmpRoot));
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`HARNESS_TEST_TMP (${tmpRoot}) must be inside HARNESS_DATA_ROOT (${dataRoot()}); CLI fixtures would be refused as outside the authorized root`);
  }
}
mkdirSync(tmpRoot, { recursive: true });
/** Keep the exempt OS temp directory separate from the project paths used in approval tests. */
export function separateApprovalTemp(t: TestContext): void {
  const temp = mkdtempSync(join(tmpRoot, 'approval-os-temp-'));
  for (const key of ['TEMP', 'TMP', 'TMPDIR']) {
    const previous = process.env[key];
    process.env[key] = temp;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  t.after(() => rmSync(temp, { recursive: true, force: true }));
}
/** Sample absolute path for fixtures that are never touched on disk: E:/<rest> on Windows, /<rest> elsewhere. */
export function abs(rest: string): string { return (isWindows ? 'E:/' : '/') + rest; }
/** Skip reason for tests that create symlinks or junctions in tmpRoot; FAT/exFAT scratch volumes have neither. */
export const linksUnsupported: string | false = (() => {
  const probe = mkdtempSync(join(tmpRoot, 'harness-link-probe-'));
  try {
    symlinkSync(probe, join(probe, 'junction'), 'junction');
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EISDIR' || code === 'ENOTSUP' ? `临时目录所在卷不支持符号链接或 junction（${code}），需要 NTFS/ext4` : false;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();
/** Skip reason for tests of Windows paths, drives, junctions or PowerShell; false on Windows. */
export const windowsOnly: string | false = isWindows ? false : 'Windows 专用（盘符、junction、PowerShell 或 Windows 工具路径）';
