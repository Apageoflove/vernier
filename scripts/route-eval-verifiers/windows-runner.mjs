/** Bind the route evaluator's fixed Node grader to Windows native process containment. */
import { runWindowsMxc } from '../../src/execution/windows-mxc.ts';

/** MXC replaces TEMP and TMP before Node starts; reset both to its declared scratch before loading candidate code. */
const scratchPrelude = 'data:text/javascript,' + encodeURIComponent(
  'const path = process.env.TMPDIR;\n' +
  'if (!path || !/^[Ee]:[\\\\/]/.test(path)) throw new Error("Missing approved E-drive scratch");\n' +
  'process.env.TEMP = path;\n' +
  'process.env.TMP = path;\n',
);

/** Provide exactly the grader's read inputs and one fresh writable scratch directory. */
export function createWindowsRouteEvalRunner({ executor, runtimeRoot }) {
  return async ({ executable, argv, cwd, shell, readRoots, writeRoots, tempDir, timeoutMs }) => {
    if (executable !== process.execPath || shell !== false ||
      writeRoots.length !== 1 || writeRoots[0] !== tempDir) {
      throw new Error('Unexpected route grader process or write scope');
    }
    return runWindowsMxc({ executor, runtimeRoot, executable, argv: ['--import', scratchPrelude, ...argv],
      cwd, readRoots, scratch: tempDir, timeoutMs });
  };
}
