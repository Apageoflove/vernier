const testPath = /(?:^|\/)(?:__tests__|tests?|specs?)\/|(?:^|\/)(?:test_|spec_)|[._-](?:tests?|spec)\.[^.]+$/iu;
const sourceFile = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|cs|rb)$/iu;

export function isTestSource(path: string): boolean {
  return testPath.test(path.replace(/\\/gu, '/')) && sourceFile.test(path);
}

type Token = { value: string; line: number };

function calls(path: string, text: string, line: number) {
  const lexer = /\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\n]*|"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|[\w$]+|\s+|./gu;
  const stream: Token[] = [];
  const hashComments = /\.(?:py|rb)$/iu.test(path);
  for (let match; (match = lexer.exec(text));) {
    const value = match[0];
    if (hashComments && value === '#') {
      const end = text.indexOf('\n', lexer.lastIndex);
      lexer.lastIndex = end < 0 ? text.length : end;
    } else if (hashComments && value.startsWith('//')) {
      stream.push({value: '//', line});
      lexer.lastIndex = match.index + 2;
    } else if (!/^\s/u.test(value) && !value.startsWith('/*') && !value.startsWith('//')) stream.push({value, line});
    line += value.split('\n').length - 1;
  }
  const result: Array<{line: number; end: number; key: string}> = [];
  const at = (i: number) => stream[i]?.value;
  for (let i = 0; i < stream.length; i++) {
    const name = at(i)!;
    if (!/^(?:expect|assert(?:[A-Z]\w*|_[a-z]\w*)?)$/u.test(name) || /^(?:function|def|fn|func)$/u.test(at(i - 1) ?? '')) continue;
    let end = i + 1;
    if (name === 'assert' && at(end) === '.') end += 2;
    if (at(end) === '!' && path.endsWith('.rs')) end++;
    const statement = name === 'assert' && /\.(?:py|java|rb)$/iu.test(path);
    if (!statement && at(end) !== '(') continue;
    let depth = 0;
    while (end < stream.length) {
      const value = at(end)!;
      if (!depth && value === ';') break;
      if (['(', '[', '{'].includes(value)) depth++;
      if ([')', ']', '}'].includes(value)) depth--;
      if (depth < 0) break;
      end++;
      if (depth || end === stream.length) continue;
      if (statement && stream[end]!.line === stream[end - 1]!.line) continue;
      if (at(end) !== '.') break;
      while (at(end) === '.' && /^\w+$/u.test(at(end + 1) ?? '')) end += 2;
      if (at(end) !== '(') break;
    }
    if (at(end) === '{') continue;
    const js = /\.[cm]?[jt]sx?$/iu.test(path);
    const key = stream.slice(i, end).flatMap(({value}, offset) => {
      const previous = at(i + offset - 1), next = at(i + offset + 1);
      // In JS a final comma after an argument or value is optional. Array holes are significant.
      if (js && value === ',' && [')', ']', '}'].includes(next ?? '') && previous !== ',' && previous !== '[') return [];
      if (js && /^(?:'[^'\\]*'|"[^"\\]*")$/u.test(value)) return [JSON.stringify(value.slice(1, -1))];
      return [value];
    });
    result.push({line: stream[i]!.line, end: stream[end - 1]!.line, key: JSON.stringify(key)});
  }
  return result;
}

export function changedAssertions(path: string, before: string, after: string, line: number, patch?: string): number[] {
  const old = calls(path, before, line), next = calls(path, after, line);
  const result = new Set<number>();
  function compare(a: typeof old, b: typeof next) {
    const counts = new Map<string, number>();
    for (const call of b) counts.set(call.key, (counts.get(call.key) ?? 0) + 1);
    for (const call of a) {
      const count = counts.get(call.key) ?? 0;
      if (count) counts.set(call.key, count - 1);
      else result.add(call.line);
    }
  }
  if (patch) {
    // Trim unchanged context so deleting the first of two identical calls reports its line.
    for (const hunk of patch.split(/^@@ -/mu).slice(1)) {
      const [header, ...rows] = hunk.split('\n');
      const range = /^(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(header!);
      if (!range) continue;
      const first = rows.findIndex(row => /^[+-]/u.test(row));
      if (first < 0) continue;
      const changed = rows.slice(first, rows.findLastIndex(row => /^[+-]/u.test(row)) + 1);
      const overlap = (items: typeof old, start: number, marker: string) => {
        const count = changed.filter(row => row.startsWith(' ') || row.startsWith(marker)).length;
        start += first;
        return items.filter(call => call.end >= start && call.line < start + count);
      };
      compare(overlap(old, Number(range[1]), '-'), overlap(next, Number(range[2]), '+'));
    }
  } else compare(old, next);
  return [...result];
}
