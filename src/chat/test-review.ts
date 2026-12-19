import { changedAssertions, isTestSource } from '../pi/assertion-review.ts';
import type { FileChange } from '../pi/progress.ts';

const skip = /\b(?:test|it|describe|suite|t)\.(?:skip|todo|only)\s*\(|\b(?:xit|xtest|xdescribe)\s*\(|\bskip\s*:\s*true\b|\bpytest\.(?:mark\.)?(?:skip|skipif|xfail)\b|\bt\.Skip(?:f|Now)?\s*\(/u;
// Ignore quoted examples and trailing comments when looking for executable markers.
const nonCode = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\/.*|\/\*.*?(?:\*\/|$)|#.*/gu;
export type TestFinding = { path: string; line: number; reason: string };
type Rows = Array<[number, string]>;

export function testReviewFindings(change: FileChange): TestFinding[] {
  const path = change.path.replace(/\\/gu, '/');
  if (!isTestSource(path)) return [];
  const findings: TestFinding[] = [];
  let added: Rows = [], removed: Rows = [];
  function inspect(lines: Rows, other: Rows, pattern: RegExp, reason: string) {
    const counts = new Map<string, number>();
    for (const [, text] of other) counts.set(text, (counts.get(text) ?? 0) + 1);
    for (const [line, text] of lines) {
      const count = counts.get(text) ?? 0;
      if (count) counts.set(text, count - 1);
      else if (!/^(?:\/\/|\/\*|\*|#)/u.test(text) && pattern.test(text.replace(nonCode, ' '))) findings.push({ path, line, reason });
    }
  }
  function flush() {
    inspect(added, removed, skip, '新增跳过或限定用例');
    added = []; removed = [];
  }
  let old = change.line, next = change.line;
  if (change.patch) {
    let inHunk = false;
    for (const row of change.patch.split('\n')) {
      const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(row);
      if (header) { flush(); old = Number(header[1]); next = Number(header[2]); inHunk = true; }
      else if (inHunk && row.startsWith('+')) added.push([next++, row.slice(1).trim()]);
      else if (inHunk && row.startsWith('-')) removed.push([old++, row.slice(1).trim()]);
      else if (inHunk && row.startsWith(' ')) { flush(); old++; next++; }
    }
  } else {
    removed = change.before.split('\n').map(text => [old++, text.trim()]);
    added = change.after.split('\n').map(text => [next++, text.trim()]);
  }
  flush();
  // Older stored changes contain only the patch or preview. Use all available hunk context.
  let assertionLines = change.assertionLines;
  if (!assertionLines) {
    if (change.patch) {
      assertionLines = [];
      for (const hunk of change.patch.split(/^@@ -/mu).slice(1)) {
        const [header, ...rows] = hunk.split('\n');
        const side = (marker: string) => rows.filter(row => row.startsWith(' ') || row.startsWith(marker)).map(row => row.slice(1)).join('\n');
        assertionLines.push(...changedAssertions(path, side('-'), side('+'), parseInt(header!, 10)));
      }
    } else assertionLines = changedAssertions(path, change.before, change.after, change.line);
  }
  for (const line of assertionLines) {
    findings.push({ path, line, reason: '移除或修改断言' });
  }
  if (change.patchTruncated || (!change.patch && change.truncated)) findings.push({ path, line: change.line, reason: '差异截短，需核对完整测试文件' });
  return findings;
}
