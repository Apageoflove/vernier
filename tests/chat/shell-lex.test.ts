/** Pure lexical regressions for the shared shell scanner: no filesystem, no env, no shell execution. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  dialectOfTool,
  lexShell,
  splitShellSegmentsConservative,
  tokenizeShellSegmentConservative,
} from '../../src/chat/shell-lex.ts';

const values = (command: string, dialect: 'powershell' | 'bash') =>
  lexShell(command, dialect).segments.map((segment) => segment.words.map((word) => word.value));

test('dialect follows the local backend default: powershell tool is PowerShell, everything else Bash', () => {
  assert.equal(dialectOfTool('powershell'), 'powershell');
  assert.equal(dialectOfTool('bash'), 'bash');
});

test('the conservative gate helpers keep the exact A1-17 behaviour after the move', () => {
  assert.deepEqual(splitShellSegmentsConservative(`echo "a && b"`), [`echo "a && b"`]);
  assert.deepEqual(splitShellSegmentsConservative(`echo "a | b"`), [`echo "a | b"`]);
  assert.deepEqual(splitShellSegmentsConservative(`python -c "a=1; b=2"`), [`python -c "a=1; b=2"`]);
  assert.deepEqual(splitShellSegmentsConservative(`a && b`), ['a', 'b']);
  assert.deepEqual(splitShellSegmentsConservative(`a; b`), ['a', 'b']);
  assert.deepEqual(splitShellSegmentsConservative(`a | b`), ['a', 'b']);
  assert.deepEqual(splitShellSegmentsConservative(`a & b`), ['a', 'b']);
  assert.deepEqual(splitShellSegmentsConservative(`a\r\nb`), ['a', 'b']);
  assert.deepEqual(tokenizeShellSegmentConservative(`python -c "print(1)"`), ['python', '-c', 'print(1)']);
  assert.deepEqual(tokenizeShellSegmentConservative(`python -c "a b c"`), ['python', '-c', 'a b c']);
  assert.deepEqual(tokenizeShellSegmentConservative(`echo 'a b'`), ['echo', 'a b']);
  assert.deepEqual(tokenizeShellSegmentConservative(`Remove-Item "my file.txt" -Recurse`), ['Remove-Item', 'my file.txt', '-Recurse']);
  // Backslash stays literal in the conservative layer even for Bash-looking text (Windows paths).
  assert.deepEqual(tokenizeShellSegmentConservative(`cat C:\\x\\y.txt`), ['cat', 'C:\\x\\y.txt']);
});

test('PowerShell single-quote doubling decodes to one literal quote and keeps the span closed', () => {
  const result = lexShell(`Write-Output 'it''s a; b'`, 'powershell');
  assert.equal(result.certain, true);
  assert.deepEqual(result.segments.map((s) => s.words.map((w) => w.value)), [['Write-Output', "it's a; b"]]);
  const word = result.segments[0]!.words[1]!;
  assert.equal(word.quoted, true);
  assert.equal(`Write-Output 'it''s a; b'`.slice(word.start, word.end), `'it''s a; b'`);
});

test('PowerShell backtick escapes resolve inside and outside double quotes; single quotes stay literal', () => {
  assert.deepEqual(values('Write-Output "a`tb"', 'powershell'), [['Write-Output', 'a\tb']]);
  assert.deepEqual(values('Write-Output a`;b', 'powershell'), [['Write-Output', 'a;b']]);
  assert.deepEqual(values(`Write-Output 'a$env:Xb'`, 'powershell'), [['Write-Output', 'a$env:Xb']]);
  const literal = lexShell(`Write-Output 'a$env:Xb'`, 'powershell');
  assert.equal(literal.certain, true, 'a dollar inside PowerShell single quotes is data, not an expansion');
});

test('Bash backslash escapes outside quotes and inside double quotes; single quotes are fully literal', () => {
  assert.deepEqual(values(`echo a\\ b`, 'bash'), [['echo', 'a b']]);
  assert.deepEqual(values(`echo "a\\"b"`, 'bash'), [['echo', 'a"b']]);
  assert.deepEqual(values(`echo 'a\\b'`, 'bash'), [['echo', 'a\\b']]);
  assert.deepEqual(values(`echo 'a; b && c'`, 'bash'), [['echo', 'a; b && c']]);
  // A backslash before an ordinary character stays literal inside Bash double quotes.
  assert.deepEqual(values(`echo "C:\\x"`, 'bash'), [['echo', 'C:\\x']]);
});

test('empty quoted arguments survive as empty words in both dialects', () => {
  for (const dialect of ['powershell', 'bash'] as const) {
    const result = lexShell(`cmd '' "" x`, dialect);
    const words = result.segments[0]!.words;
    assert.deepEqual(words.map((w) => w.value), ['cmd', '', '', 'x'], dialect);
    assert.equal(words[1]!.empty, true, dialect);
    assert.equal(words[2]!.empty, true, dialect);
    assert.equal(words[1]!.quoted, true, dialect);
  }
});

test('separators inside quotes never split; separators outside quotes do, with positions', () => {
  for (const dialect of ['powershell', 'bash'] as const) {
    const command = `python -c "x=1; start notepad" && echo done`;
    const result = lexShell(command, dialect);
    assert.equal(result.segments.length, 2, dialect);
    assert.deepEqual(result.segments[0]!.words.map((w) => w.value), ['python', '-c', 'x=1; start notepad'], dialect);
    assert.equal(result.segments[0]!.separator, '&&', dialect);
    assert.deepEqual(result.segments[1]!.words.map((w) => w.value), ['echo', 'done'], dialect);
    for (const segment of result.segments) {
      assert.equal(command.slice(segment.start, segment.end), segment.text, dialect);
      for (const word of segment.words) {
        assert.ok(word.start >= segment.start && word.end <= segment.end, dialect);
      }
    }
  }
});

test('comments are not commands: line comments and PowerShell block comments', () => {
  const bash = lexShell(`echo ok # rm -rf /`, 'bash');
  assert.deepEqual(bash.segments.map((s) => s.words.map((w) => w.value)), [['echo', 'ok']]);
  const ps = lexShell(`echo ok <# rm -rf / #> ; echo two`, 'powershell');
  assert.deepEqual(ps.segments.map((s) => s.words.map((w) => w.value)), [['echo', 'ok'], ['echo', 'two']]);
  // A hash inside a word is data, not a comment.
  assert.deepEqual(values(`echo a#b`, 'bash'), [['echo', 'a#b']]);
});

test('redirection operators are recorded without ending the segment; fd duplication is one operator', () => {
  const bash = lexShell(`npm test 2>&1 > out.txt`, 'bash');
  assert.equal(bash.segments.length, 1);
  assert.deepEqual(bash.segments[0]!.operators.map((o) => o.text), ['2>&1', '>']);
  assert.deepEqual(bash.segments[0]!.words.map((w) => w.value), ['npm', 'test', 'out.txt']);
  const ps = lexShell(`Get-ChildItem . >> list.txt`, 'powershell');
  assert.deepEqual(ps.segments[0]!.operators.map((o) => o.text), ['>>']);
});

test('dynamic constructs are never certain: subexpressions, expansions, groups, here-strings, dynamic heads', () => {
  const cases: Array<[string, 'powershell' | 'bash']> = [
    [`Write-Output "$('a > C:/x')"`, 'powershell'],
    [`Write-Output $env:TEMP`, 'powershell'],
    [`& $tool file`, 'powershell'],
    [`Write-Output @'\na\n'@`, 'powershell'],
    [`echo $(rm x)`, 'bash'],
    ['echo `rm x`', 'bash'],
    [`echo \${HOME}`, 'bash'],
    [`$cmd file`, 'bash'],
    [`git status $(rm x)`, 'powershell'],
    [`{ echo a; }`, 'bash'],
    [`(echo a)`, 'powershell'],
  ];
  for (const [command, dialect] of cases) {
    const result = lexShell(command, dialect);
    assert.equal(result.certain, false, `${dialect}: ${command}`);
    assert.ok(result.uncertainties.length > 0, `${dialect}: ${command}`);
  }
  const dynamicHead = lexShell(`$cmd file`, 'bash');
  assert.ok(dynamicHead.uncertainties.includes('dynamic-head'));
});

test('ambiguity is never certain: unterminated quotes, dangling escapes, smart quotes', () => {
  const cases: Array<[string, 'powershell' | 'bash']> = [
    [`Write-Output 'open`, 'powershell'],
    [`echo "open`, 'bash'],
    [`echo ‘smart’`, 'bash'],
    [`Write-Output ‘smart’`, 'powershell'],
    ['echo a\\', 'bash'],
    ['Write-Output a`', 'powershell'],
  ];
  for (const [command, dialect] of cases) {
    assert.equal(lexShell(command, dialect).certain, false, `${dialect}: ${command}`);
  }
});

test('static literal commands are certain and keep every source position recoverable', () => {
  const command = `Write-Output 'a > C:/sample.txt' > 'C:/real report.txt'`;
  const result = lexShell(command, 'powershell');
  assert.equal(result.certain, true);
  const words = result.segments[0]!.words;
  assert.deepEqual(words.map((w) => w.value), ['Write-Output', 'a > C:/sample.txt', 'C:/real report.txt']);
  assert.equal(command.slice(words[2]!.start, words[2]!.end), `'C:/real report.txt'`);
  assert.deepEqual(result.segments[0]!.operators.map((o) => o.text), ['>']);
});
