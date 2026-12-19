/** Describe and verify the Node runner's test-file events. */
type Counts = { tests: number; passed: number; failed: number; skipped: number; todo: number; cancelled: number };
type ReporterEvent = {
  type: string; file?: string; counts?: Counts; success?: boolean; caseType?: string;
  skip?: boolean | string; todo?: boolean | string; failureType?: string; causeCode?: string;
};

// The host passes this reporter as a data URL so the child gets no read grant for host sources.
const reporter = `export default async function* reporter(source) {
  for await (const { type, data } of source) {
    if (!['test:pass', 'test:fail', 'test:summary'].includes(type)) continue;
    const { file, skip, todo, details, counts, success } = data;
    yield JSON.stringify({ type, file, skip, todo, counts, success,
      caseType: details?.type, failureType: details?.error?.failureType,
      causeCode: details?.error?.cause?.code }) + '\\n';
  }
}`;
export const nodeTestReporterSpecifier = `data:text/javascript;base64,${Buffer.from(reporter).toString('base64')}`;

/** Require nonzero actual cases in the target file and distinguish assertions from runner failures. */
export function observeNodeTestFile(stdout: string, file: string, exitCode: number | null) {
  let events: (ReporterEvent | null)[];
  try { events = stdout.trim().split(/\r?\n/).map(line => JSON.parse(line)); }
  catch { return { passed: false, assertionFailed: false, counts: null }; }
  const summaries = events.filter(event => event?.type === 'test:summary' && event.file === file);
  const summary = summaries.length === 1 ? summaries[0] : null;
  const counts = summary?.counts ?? null;
  const cases = events.filter(event => event?.file === file && event.caseType === 'test' &&
    (event.type === 'test:pass' || event.type === 'test:fail'));
  if (!counts || ![counts.tests, counts.passed, counts.failed].every(value => Number.isSafeInteger(value) && value >= 0) ||
    counts.tests === 0 || counts.tests !== cases.length || counts.skipped !== 0 || counts.todo !== 0 ||
    counts.cancelled !== 0 || cases.some(event => event?.skip || event?.todo)) {
    return { passed: false, assertionFailed: false, counts: null };
  }
  const failures = cases.filter(event => event?.type === 'test:fail');
  const passed = summary?.success === true && exitCode === 0 &&
    counts.passed === counts.tests && counts.failed === 0 && failures.length === 0;
  const assertionFailed = summary?.success === false && exitCode === 1 && counts.failed > 0 &&
    counts.passed + counts.failed === counts.tests && failures.length === counts.failed &&
    failures.every(event => event?.failureType === 'testCodeFailure' && event.causeCode === 'ERR_ASSERTION');
  return { passed, assertionFailed, counts };
}
