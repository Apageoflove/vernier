// Generates the golden data for the Rust port of src/chat/shell-lex.ts from the TypeScript
// implementation itself (the TS source is the single source of truth).
//
//   node --disable-warning=ExperimentalWarning rust/tools/gen-shell-lex-golden.mjs           write
//   node --disable-warning=ExperimentalWarning rust/tools/gen-shell-lex-golden.mjs --check   regenerate
//        and compare byte for byte with the file on disk (non-zero exit on any difference)
//
// Output: rust/crates/vernier-shell-lex/tests/golden/shell-lex.jsonl (LF line endings).
//   line 1   header (format, counts, seed, sha256 of the TS source)
//   line 2+  one case per line: { id, input, split, tokenize, dialectOfTool, lex: [{dialect, result}] }
// String encoding: a well-formed string is written as a JSON string; a string holding a lone
// surrogate is written as { "u16": [code units] } so no reader ever has to guess.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE_URL = new URL('../../src/chat/shell-lex.ts', import.meta.url);
const GOLDEN_PATH = fileURLToPath(new URL('../crates/vernier-shell-lex/tests/golden/shell-lex.jsonl', import.meta.url));
const SEED = 0x5eed1217;
const RANDOM_COUNT = 2000;
const RANDOM_MAX_UNITS = 64;
const FIXED_MIN = 300;

const ts = await import(SOURCE_URL.href);

// ---------------------------------------------------------------------------------------------
// Fixed corpus
// ---------------------------------------------------------------------------------------------

// JS \s set (non-unicode mode) plus three look-alikes that are NOT \s.
const SPACE_LIKE = [
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005,
  0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
  0x85, 0x200b, 0x180e,
].map((code) => String.fromCharCode(code));
const SEPARATORS = [';', '|', '&&', '||', '&', '\n', '\r', '\r\n'];

const HANDWRITTEN = [
  // The inputs used by tests/chat/shell-lex.test.ts.
  'echo "a && b"', 'echo "a | b"', 'python -c "a=1; b=2"', 'a && b', 'a; b', 'a | b', 'a & b', 'a\r\nb',
  'python -c "print(1)"', 'python -c "a b c"', "echo 'a b'", 'Remove-Item "my file.txt" -Recurse',
  'cat C:\\x\\y.txt', "Write-Output 'it''s a; b'", 'Write-Output "a`tb"', 'Write-Output a`;b',
  "Write-Output 'a$env:Xb'", 'echo a\\ b', 'echo "a\\"b"', "echo 'a\\b'", "echo 'a; b && c'",
  'echo "C:\\x"', `cmd '' "" x`, 'python -c "x=1; start notepad" && echo done', 'echo ok # rm -rf /',
  'echo ok <# rm -rf / #> ; echo two', 'echo a#b', 'npm test 2>&1 > out.txt', 'Get-ChildItem . >> list.txt',
  `Write-Output "$('a > C:/x')"`, 'Write-Output $env:TEMP', '& $tool file', "Write-Output @'\na\n'@",
  'echo $(rm x)', 'echo `rm x`', 'echo ${HOME}', '$cmd file', 'git status $(rm x)', '{ echo a; }', '(echo a)',
  "Write-Output 'open", 'echo "open', 'echo \u2018smart\u2019', 'Write-Output \u2018smart\u2019', 'echo a\\',
  'Write-Output a`', "Write-Output 'a > C:/sample.txt' > 'C:/real report.txt'",
  // Empty and whitespace-only input.
  '', ' ', '\n', '\r', '\r\n', '\n\n', ' \t ', ';', ';;', '&&', '||', '&', '|', '&&&', '|||', '; ;', '\r\r\n\n',
  // Quotes.
  "''", '""', "'a'", '"a"', "a'b'c", 'a"b"c', `'a'"b"`, `"a"'b'`, "'a''b'", "''''", "'''", "'a\nb'", '"a\nb"',
  `"a'b"`, `'a"b'`, "'", '"', "a'", 'a"', `'a" b`, `"a' b`, "'' ''", '"" ""', "x''y", 'x""y', "''x", '""x',
  "'a'  'b'", '"a;b" ; c', "'a|b' | c", 'a "b c" d', "a 'b c' d", "'\u2028'", '"\u2029"', "''\n''",
  // Comments.
  '#', '# a', 'a # b', 'a #b\nc', 'a #b\rc', 'a #b\r\nc', '#a;b', 'a;#b', 'a# b', 'a #', '"a" #b', "'#' a",
  '<#', '<# a', '<##>', '<# a #>', 'a<#b#>c', 'a <# b\nc #> d', '<# a #> b', 'a <# b', '<#>', '<# #> #> x',
  'a<#', '#<# a #>', '<# a # b #> c', 'a <#b#>;c', '<#a#><#b#>c',
  // PowerShell call operator and ampersands.
  '& a', '&a', '& "a b" c', 'a & b', 'a; & b', ' & a', '& ', '&\n', '& & a', '&;a', '&|a', '& a & b', '&&a',
  '& > a', '( & a', 'a &', '&\ta', '&', '& #a', '&>a', '&>>a', '& &>a', 'a&b', '"&" a', '&"a"',
  // Groups.
  '(', ')', '{', '}', '()', '{}', '(a)', '{a}', 'a(b)c', 'a{b}c', '(a;b)', '{a|b}', 'f() { a; }', '((a))',
  'a ( b', '$(a) (b)', '@(1,2)', '@{a=1}', 'x=(1 2)', 'if (a) { b }',
  // Here-strings and @.
  "@'", '@"', "@'\na\n'@", '@"\na\n"@', "@'a'@", '@"a"@', "a @'b'@ c", "@'a", '@"a', "@''@", '@""@',
  "@'a'@;b", '@"a"@|b', "x@'a'@y", "@'a\"@", "@\"a'@", '@', '@a', 'a@b', "@ 'a'", "@'a'@'b'", "@'\n$x\n'@ ; y",
  // Smart quotes.
  '\u2018', '\u2019', '\u201c', '\u201d', '\u201ca b\u201d', 'a\u2018b', '\u2018a;b\u2019', '"\u2018"', "'\u201c'",
  '\u201a', '\u201e', '\u2018\n\u2019',
  // Backtick / backslash escapes and continuations.
  '`', '``', '`a', 'a`', 'a`b', '`\n', '`\r', '`\r\n', 'a`\nb', 'a`\rb', 'a`\r\nb', '`\na', '`\n a', ' `\n ',
  'a `\n b', '`n', '`0', '` ', '`;', '`"', "`'", '`$', '`#', '`&', '`|', '`(', 'a`\n', '"`', '"a`', '"`"', '"`""',
  '\\', '\\\\', '\\a', 'a\\', 'a\\b', '\\\n', '\\\r', '\\\r\n', 'a\\\nb', 'a\\\rb', 'a\\\r\nb', '\\\na', '\\\n a',
  ' \\\n ', 'a \\\n b', '\\ ', '\\;', '\\"', "\\'", '\\$', '\\#', '\\&', '\\|', '\\(', '\\`', 'a\\\n', '"\\',
  '"a\\', '"\\"', '"\\""', '"\\\n"', '"a\\\nb"', '"\\$x"', '"\\`x`"', '"\\\\"', '"\\a"', "'\\'", "'\\''",
  'C:\\Users\\x\\y.txt', '\\\\server\\share\\x', '%USERPROFILE%\\x', '`\n`\n', '\\\n\\\n', '`\n;a', '\\\n;a',
  // Backtick substitution.
  '`a`', '`a` b', 'a `b` c', '`a', 'a `b', '"`a`"', '"`a"', '"a `b` c"', '"`"', '`a;b`', '`a\nb`', '``a', 'x`a`y',
  '"`a` `b"', '`a` `b', '"$x`y`"',
  // Unicode, surrogate pairs and lone surrogates.
  '\u00e9', 'caf\u00e9 \u4e2d\u6587', '\ud83d\ude00', 'a\ud83d\ude00b', '"\ud83d\ude00"', "'\ud83d\ude00' x",
  '\ud83d\ude00;\ud83d\ude00', '$\ud83d\ude00', '\ud800', '\udc00', 'a\ud800', '\udc00a', '\ud800 \udc00',
  '\udc00\ud800', '"\ud800"', "'\udc00", '\ud800;\udc00', '$\ud800', '`\ud800', '\\\udc00', '\ud800\n\udc00',
  '\u0000', 'a\u0000b', '\u0660', '$\u00e9', '\u0661>&1', '\ud800\ud800', '<#\ud800#>\udc00', "@'\ud800",
  // Mixed realistic commands.
  'git commit -m "fix: a && b" && git push', 'ls -la | grep foo > out.txt 2>&1', 'cat <<EOF\nx\nEOF',
  'diff <(ls a) <(ls b)', 'echo hi >&2', 'cmd 2>/dev/null', 'cmd &>/dev/null &', 'a=1 b=2 cmd',
  'Get-Process | Where-Object { $_.CPU -gt 1 } | Select-Object -First 3', 'rm -rf "$HOME/x" ; echo done',
  'Write-Output "a$($b.c)d"', 'Write-Output "${env:TEMP}\\x"', 'echo "${a:-b}"', 'echo "$(echo "$(x)")"',
  'Set-Content -Path C:\\a.txt -Value \'x\' *> $null', 'npm run build 1>out.log 2>err.log', 'tee >(wc -l)',
  'a |& b', 'a ||| b', 'a &&& b', 'a;;b', 'a |\n b', 'for i in 1 2; do echo $i; done', 'x 2>&1 3>&2 4>&-',
  'echo a > b < c >> d << e', 'ls 2 >&1', 'ls "2">&1', 'ls 2x>&1', 'ls >&', 'ls >&\n', 'ls > &1', 'ls >>&2',
  'ls <&0', 'ls <>&1', 'ls 12>&34 x', 'ls )&>1', 'ls (>&1', 'ls >&>&1', '2>&1', '>&1', '&>1', '>', '<', '>>', '<<',
  '\t\ta\t\tb\t\t', '  a  ;  b  ', 'a\u00a0b;\u3000c', 'a\u2028b\u2029c', '\ufeffa', 'a\u000bb\u000cc',
];

function buildFixedCorpus() {
  const out = [...HANDWRITTEN];
  for (const ch of SPACE_LIKE) out.push(`a${ch}b`, `"a${ch}b" c${ch}`);
  for (const sep of SEPARATORS) {
    out.push(`a${sep}b`, `a ${sep} b`, `"a${sep}b"`, `'a${sep}b'`, `${sep}a`, `a${sep}`, `a${sep}${sep}b`, `a #c${sep}b`);
  }
  for (const ch of ['0', 'a', 'b', 'f', 'n', 'r', 't', 'v', 'x', 'e', '`', '"', '$', "'", ' ', '\n']) {
    out.push('a`' + ch + 'b', '"a`' + ch + 'b"');
  }
  for (const ch of ['$', '`', '"', '\\', '\n', '\r', 'a', ' ', "'"]) {
    out.push(`"a\\${ch}b"`, `a\\${ch}b`);
  }
  const redirections = [
    '>', '>>', '<', '<<', '2>', '2>>', '2>&1', '1>&2', '&>', '&>>', '>&', '>&2', '<&0', '2> &1', '"2">&1',
    'x2>&1', '22>&1', '>&>', '<>&1', '&>1 2', '>>>', '<<<', '<(', '>(', '2>&', '&>&>', '>|', '<>', ' 2>&1 ',
    ' >&12>', '>>&', '><&', '$x>&1', "''>&1", '2`>&1', '2\\>&1',
  ];
  for (const op of redirections) out.push(`cmd ${op} out`, `cmd${op}out`);
  const dollars = [
    '$x', '${x}', '$(x)', '$', '$$', '$1', '$env:TEMP', '${', '$(', '$(a(b)c)', '${a{b}c}', '$)', '$}', '$(a))',
    'a$x', '"$x"', '"${x"', '"$(x"', '"a$"', '$x.y', '$x:y', '$_', '$(a "b)" c)', 'x $y', 'x=$y z', 'a $( b',
    '${a}b$c', '"$x" $y', '"a" $b', "'a'$b", '$x;$y', '$x|$y', '$(a;b)', '${a;b}', '$(\n)', '"$(a "b" c)"',
    '$((1+2))', '${a}}', '$(a{b)', '${a(b}', '"$"', '"$ "', '$ x', '$\n', '$;', '$"a"', "$'a'", '$`', '$\\',
    'x "$(" y', '"${" x', '$:', '$::a b', '$a-b', '$a$b', '$(a)$(b)', ';$x', '&&$x', 'a\n$x', '& $x', '&$x',
  ];
  out.push(...dollars);
  const unique = [...new Set(out)];
  if (unique.length < FIXED_MIN) throw new Error(`fixed corpus too small: ${unique.length} < ${FIXED_MIN}`);
  return unique;
}

// Extra (input, dialect) pairs proving that `dialect` is echoed and only the exact string
// "powershell" selects PowerShell semantics.
const DIALECT_ECHO = [
  ['a`;b', ''], ['a`;b', 'PowerShell'], ['a`;b', 'pwsh'], ['a`;b', 'powershell '], ['a`;b', 'zsh'],
  ['& x', 'POWERSHELL'], ['& x', 'cmd'], ["@'a'@", 'sh'], ['<# a #> b', 'fish'], ['a\\ b', '\ud800'],
  ['a\\ b', 'power\u0000shell'], ["'it''s'", 'bash '],
];

// ---------------------------------------------------------------------------------------------
// Seeded pseudo-random corpus (well-formed strings only)
// ---------------------------------------------------------------------------------------------

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const RANDOM_HOT = ['"', "'", '`', '\\', '$', '(', ')', '{', '}', '<', '>', '&', '|', ';', '#', '@', '\n', '\r', ' ', '\t'];
const RANDOM_WARM = [
  'a', 'b', 'x', '0', '1', '2', '9', '_', ':', '-', '=', '/', '.', '\r\n', '&&', '||', '2>&1', '&>', '<#', '#>',
  "@'", "'@", '@"', '"@', '$(', '${', '\u00a0', '\u1680', '\u2003', '\u2028', '\u2029', '\u202f', '\u205f',
  '\u3000', '\ufeff', '\u000b', '\u000c', '\u2018', '\u2019', '\u201c', '\u201d', '\u00e9', '\u4e2d',
  '\ud83d\ude00', '\ud840\udc00', 'echo', 'n', 't', 'r', 'v', 'f', 'e',
];

function buildRandomCorpus() {
  const random = mulberry32(SEED);
  const out = [];
  for (let n = 0; n < RANDOM_COUNT; n++) {
    const target = Math.floor(random() * (RANDOM_MAX_UNITS + 1));
    let s = '';
    while (s.length < target) {
      const pool = random() < 0.6 ? RANDOM_HOT : RANDOM_WARM;
      const piece = pool[Math.floor(random() * pool.length)];
      if (s.length + piece.length > RANDOM_MAX_UNITS) break;
      s += piece;
    }
    if (!s.isWellFormed() || s.length > RANDOM_MAX_UNITS) throw new Error(`bad random case ${n}`);
    out.push(s);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Golden construction and coverage assertions
// ---------------------------------------------------------------------------------------------

function makeCase(id, input, dialects) {
  return {
    id,
    input,
    split: ts.splitShellSegmentsConservative(input),
    tokenize: ts.tokenizeShellSegmentConservative(input),
    dialectOfTool: ts.dialectOfTool(input),
    lex: dialects.map((dialect) => ({ dialect, result: ts.lexShell(input, dialect) })),
  };
}

const REACHABLE_CODES = [
  'unbalanced-expansion', 'expansion', 'unterminated-block-comment', 'executable-group', 'process-substitution',
  'here-string', 'unterminated-here-string', 'unterminated-quote', 'unterminated-backtick', 'smart-quote',
  'dangling-escape', 'dynamic-head',
];
// The TS doc comment lists seven separators; a lone "\r" is an eighth one the code really emits.
const EXPECTED_SEPARATORS = [';', '|', '&&', '||', '&', '\n', '\r\n', '\r', null];

/** Branch-level coverage, evaluated on the fixed corpus only so it cannot pass by random luck. */
function assertCoverage(fixedCases) {
  const codes = { bash: new Set(), powershell: new Set() };
  const separators = { bash: new Set(), powershell: new Set() };
  const hit = new Set();
  const mark = (name, condition) => { if (condition) hit.add(name); };
  for (const c of fixedCases) {
    for (const { dialect, result } of c.lex) {
      if (dialect !== 'bash' && dialect !== 'powershell') continue;
      const ps = dialect === 'powershell';
      for (const code of result.uncertainties) codes[dialect].add(code);
      mark(`${dialect}:certain`, result.certain);
      mark(`${dialect}:multi-code-order`, result.uncertainties.length >= 2);
      mark(`${dialect}:no-segments`, result.segments.length === 0);
      for (const segment of result.segments) {
        separators[dialect].add(segment.separator);
        mark(`${dialect}:segment-without-words`, segment.words.length === 0);
        for (const op of segment.operators) {
          mark(`${dialect}:fd-merge`, /^\d+>&\d+$/.test(op.text));
          mark(`${dialect}:amp-redirect`, /^&>+\d*$/.test(op.text));
          mark(`${dialect}:redirect-merge-no-fd`, /^[<>]+&/.test(op.text));
          mark(`${dialect}:append`, op.text === '>>');
          mark(`${dialect}:input`, op.text === '<');
          mark(`${dialect}:group`, /^[(){}]$/.test(op.text));
        }
        for (const word of segment.words) {
          mark(`${dialect}:empty-quoted`, word.empty && word.quoted);
          mark(`${dialect}:empty-unquoted-continuation`, word.empty && !word.quoted);
          mark(`${dialect}:dynamic`, word.dynamic);
          mark(`${dialect}:quoted-nonempty`, word.quoted && !word.empty);
          mark(`${dialect}:lone-surrogate-value`, !word.value.isWellFormed());
          if (ps) mark('powershell:call-operator', word.value === '&' && !word.quoted);
          if (ps) mark('powershell:call-operator-glued', word.value.length > 1 && word.value.startsWith('&') && c.input.startsWith('&'));
          if (ps) mark('powershell:doubled-single-quote', word.quoted && c.input.includes("''") && word.value.includes("'"));
          if (ps) mark('powershell:escape-decoded', /[\0\x07\b\f\n\r\t\v]/.test(word.value) && c.input.includes('`'));
          if (!ps) mark('bash:escaped-space', word.value.includes(' ') && !word.quoted && c.input.includes('\\ '));
        }
      }
    }
  }
  const problems = [];
  for (const dialect of ['bash', 'powershell']) {
    for (const code of codes[dialect]) {
      if (!REACHABLE_CODES.includes(code)) problems.push(`${dialect}: unexpected uncertainty code ${JSON.stringify(code)}`);
    }
    for (const separator of EXPECTED_SEPARATORS) {
      if (!separators[dialect].has(separator)) problems.push(`${dialect}: separator ${JSON.stringify(separator)} never produced`);
    }
  }
  const all = new Set([...codes.bash, ...codes.powershell]);
  for (const code of REACHABLE_CODES) if (!all.has(code)) problems.push(`uncertainty code ${code} never produced`);
  // Dialect-specific codes must come from the dialect that owns the branch.
  const owners = {
    bash: ['process-substitution', 'unterminated-backtick'],
    powershell: ['unterminated-block-comment', 'here-string', 'unterminated-here-string'],
  };
  for (const [dialect, list] of Object.entries(owners)) {
    const other = dialect === 'bash' ? 'powershell' : 'bash';
    for (const code of list) {
      if (!codes[dialect].has(code)) problems.push(`${dialect}: ${code} never produced`);
      if (codes[other].has(code)) problems.push(`${other}: ${code} produced by the wrong dialect`);
    }
  }
  for (const code of REACHABLE_CODES) {
    if (owners.bash.includes(code) || owners.powershell.includes(code)) continue;
    for (const dialect of ['bash', 'powershell']) {
      if (!codes[dialect].has(code)) problems.push(`${dialect}: ${code} never produced`);
    }
  }
  if (all.has('heredoc')) problems.push('heredoc was produced: the dead-branch assumption no longer holds');
  const required = [];
  for (const dialect of ['bash', 'powershell']) {
    for (const name of [
      'certain', 'multi-code-order', 'no-segments', 'segment-without-words', 'fd-merge', 'amp-redirect',
      'redirect-merge-no-fd', 'append', 'input', 'group', 'empty-quoted', 'empty-unquoted-continuation',
      'dynamic', 'quoted-nonempty', 'lone-surrogate-value',
    ]) required.push(`${dialect}:${name}`);
  }
  required.push('powershell:call-operator', 'powershell:call-operator-glued', 'powershell:doubled-single-quote',
    'powershell:escape-decoded', 'bash:escaped-space');
  for (const name of required) if (!hit.has(name)) problems.push(`coverage predicate not hit: ${name}`);
  if (problems.length > 0) throw new Error(`coverage assertions failed:\n  ${problems.join('\n  ')}`);
  return { codes: REACHABLE_CODES.length, separators: EXPECTED_SEPARATORS.length, predicates: required.length };
}

function encodeStrings(_key, value) {
  if (typeof value === 'string' && !value.isWellFormed()) {
    const units = [];
    for (let i = 0; i < value.length; i++) units.push(value.charCodeAt(i));
    return { u16: units };
  }
  return value;
}

function build() {
  const fixed = buildFixedCorpus();
  const random = buildRandomCorpus();
  const width = 4;
  const fixedCases = fixed.map((input, n) => makeCase(`fixed-${String(n + 1).padStart(width, '0')}`, input, ['bash', 'powershell']));
  const coverage = assertCoverage(fixedCases);
  const echoCases = DIALECT_ECHO.map(([input, dialect], n) => makeCase(`dialect-${String(n + 1).padStart(width, '0')}`, input, [dialect]));
  const randomCases = random.map((input, n) => makeCase(`random-${String(n + 1).padStart(width, '0')}`, input, ['bash', 'powershell']));
  const header = {
    format: 'vernier-shell-lex-golden',
    version: 1,
    source: 'src/chat/shell-lex.ts',
    sourceSha256: createHash('sha256').update(readFileSync(SOURCE_URL)).digest('hex'),
    seed: SEED,
    fixed: fixedCases.length,
    dialectEcho: echoCases.length,
    random: randomCases.length,
  };
  const lines = [header, ...fixedCases, ...echoCases, ...randomCases].map((item) => JSON.stringify(item, encodeStrings));
  return { bytes: Buffer.from(lines.join('\n') + '\n', 'utf8'), header, coverage };
}

const check = process.argv.includes('--check');
const { bytes, header, coverage } = build();
const digest = createHash('sha256').update(bytes).digest('hex');
console.log(`fixed=${header.fixed} dialectEcho=${header.dialectEcho} random=${header.random} seed=0x${SEED.toString(16)}`);
console.log(`coverage: ${coverage.codes} reachable uncertainty codes, ${coverage.separators} separator values (incl. null), ${coverage.predicates} branch predicates - all hit`);
console.log(`bytes=${bytes.length} sha256=${digest}`);
if (check) {
  if (!existsSync(GOLDEN_PATH)) { console.error(`CHECK FAILED: ${GOLDEN_PATH} does not exist`); process.exit(1); }
  const disk = readFileSync(GOLDEN_PATH);
  if (!disk.equals(bytes)) {
    let offset = 0;
    while (offset < disk.length && offset < bytes.length && disk[offset] === bytes[offset]) offset++;
    const line = bytes.subarray(0, offset).filter((b) => b === 0x0a).length + 1;
    console.error(`CHECK FAILED: golden file differs from a fresh generation (disk ${disk.length} bytes, fresh ${bytes.length} bytes, first difference at byte ${offset}, line ${line})`);
    process.exit(1);
  }
  console.log(`CHECK OK: ${GOLDEN_PATH} is byte-identical to a fresh generation`);
} else {
  mkdirSync(dirname(GOLDEN_PATH), { recursive: true });
  writeFileSync(GOLDEN_PATH, bytes);
  console.log(`wrote ${GOLDEN_PATH}`);
}
