/** Execute a host-selected Node test against the sealed work-item image. */
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { nodeTestReporterSpecifier, observeNodeTestFile } from '../execution/node-test-report.ts';
import { runWindowsMxc } from '../execution/windows-mxc.ts';
import type { WorkItemChecker, WorkItemCheckPlan } from './work-item-check-service.ts';

const runnerFlags = ['--disable-warning=ExperimentalWarning', '--test', '--test-timeout=8000',
  '--test-reporter', nodeTestReporterSpecifier] as const;
const testFilePattern = /^[\w.-]+\.test\.[cm]?[jt]s$/u;

/** Bind a project-relative test file into the only supported host-owned argument vector. */
export function workItemNodePlan(testPath: string, executable = process.execPath): WorkItemCheckPlan {
  const parts = testPath.split('/');
  if (testPath.length > 512 || !testFilePattern.test(parts.at(-1) ?? '') ||
    parts.some(part => !/^[\w-][\w.-]*$/u.test(part) || part.endsWith('.'))) {
    throw new Error('Work item check requires a project-relative test path');
  }
  return { argv: [executable, ...runnerFlags, testPath] };
}

/** Keep the candidate image and scratch on distinct access grants; only the reporter can qualify a pass. */
export function createWorkItemNodeChecker({ executor, runtimeRoot, executable = process.execPath, run = runWindowsMxc }: {
  executor: string; runtimeRoot: string; executable?: string; run?: typeof runWindowsMxc;
}): WorkItemChecker {
  return async ({ imageRoot, argv }) => {
    if (argv.length !== runnerFlags.length + 2 || argv[0] !== executable) {
      throw new Error('Unexpected work item test plan');
    }
    const testPath = argv.at(-1) ?? '';
    const plan = workItemNodePlan(testPath, executable);
    if (argv.some((part, index) => part !== plan.argv[index])) {
      throw new Error('Unexpected work item test plan');
    }
    const testFile = join(imageRoot, ...testPath.split('/'));
    if (!fs.lstatSync(testFile).isFile()) throw new Error('The selected test is absent from the image');
    const scratch = fs.mkdtempSync(join(runtimeRoot, 'work-item-check-temp-'));
    try {
      const { exitCode, stdout } = await run({ executor, runtimeRoot, executable,
        argv: [...runnerFlags, testFile], cwd: imageRoot, readRoots: [imageRoot], scratch, timeoutMs: 30_000 });
      const observed = observeNodeTestFile(stdout, testFile, exitCode);
      const observation = observed.passed && observed.counts
        ? { kind: 'node-test' as const, passed: observed.counts.passed, failed: observed.counts.failed }
        : { kind: 'exit-code' as const };
      return { exitCode, observation };
    } finally {
      if (dirname(fs.realpathSync.native(scratch)) === fs.realpathSync.native(runtimeRoot) &&
        fs.lstatSync(scratch).isDirectory()) fs.rmSync(scratch, { recursive: true, maxRetries: 3 });
    }
  };
}
