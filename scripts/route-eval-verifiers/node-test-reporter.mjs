/** Describe Node test results from the runner's structured event stream. */
export default async function* reporter(source) {
  for await (const { type, data } of source) {
    if (!['test:pass', 'test:fail', 'test:summary'].includes(type)) continue;
    const { file, skip, todo, details, counts, success } = data;
    yield JSON.stringify({ type, file, skip, todo, counts, success,
      caseType: details?.type, failureType: details?.error?.failureType,
      causeCode: details?.error?.cause?.code }) + '\n';
  }
}
