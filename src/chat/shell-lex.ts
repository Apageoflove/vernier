/**
 * Shared shell lexical scanner for the two local backends (PowerShell and Bash).
 *
 * Two layers live here on purpose:
 *  - `splitShellSegmentsConservative` / `tokenizeShellSegmentConservative` are the established,
 *    deliberately conservative gate helpers (quote-aware, backslash/backtick treated as literal).
 *    They are moved here verbatim so permissions.ts and discipline.ts share one implementation and
 *    no hard gate can be relaxed by a cleverer parse. A1-17 pins their exact behaviour.
 *  - `lexShell` is a faithful, dialect-aware scan that keeps source positions, empty arguments,
 *    PowerShell single-quote doubling / backtick escapes and Bash backslash / single-quote semantics,
 *    and distinguishes command separators from quotes, escapes and comments. It is advisory: it is
 *    only for safe, certain display and command classification. Whenever a construct is dynamic
 *    (subexpressions, expansions, a dynamic command head, an executable script/group) or ambiguous,
 *    `certain` is false and callers MUST fall back to the conservative gate path — never downgrade.
 */

/** The two dialects the local execution backend actually defaults to (Windows PowerShell, Git/Unix Bash). */
export type ShellDialect = 'powershell' | 'bash';

/** A half-open source range [start, end) into the original command text. */
export interface LexSpan {
  start: number;
  end: number;
}

/** One argument word, with its decoded value and the exact source span (quotes included). */
export interface LexWord extends LexSpan {
  /** Decoded argument value (quotes removed, doubling/escapes resolved); may be the empty string. */
  value: string;
  /** True when any part of the word was quoted. */
  quoted: boolean;
  /** True when the word is an explicitly empty argument (`''` or `""`). */
  empty: boolean;
  /** True when the word's value depends on a shell expansion, so the literal value is not trustworthy. */
  dynamic: boolean;
}

/** A redirection/operator token that is not a command separator and not an argument word. */
export interface LexOperator extends LexSpan {
  text: string;
}

/** One command segment: the text between command separators, with its words and operators. */
export interface LexSegment extends LexSpan {
  text: string;
  words: LexWord[];
  operators: LexOperator[];
  /** The separator that ended this segment (';', '|', '&&', '||', '&', '\n', '\r\n'), or null at EOF. */
  separator: string | null;
}

/** Result of a faithful scan. `certain` false means the caller must keep the conservative gate path. */
export interface ShellLexResult {
  dialect: ShellDialect;
  segments: LexSegment[];
  /** True only when the whole command is static and unambiguous (no dynamic/ambiguous construct). */
  certain: boolean;
  /** Stable codes describing why the scan is not certain; empty when certain. */
  uncertainties: string[];
}

/**
 * Split a command into segments on shell separators that are NOT inside a quoted span.
 *
 * A backslash is deliberately NOT an escape character here. Windows paths are full of them
 * (`C:\x`, `\\server\share`, `%USERPROFILE%\x`) and treating them as escapes silently rewrites the
 * path, which previously turned a refused `deny` into an `ask` or even an `allow`. Not honouring
 * escapes is also the conservative direction: an escaped quote closes the span early, so more of the
 * command is parsed as separate segments and more of it is subject to the checks.
 *
 * Moved verbatim from permissions.ts so the gate path and discipline share one conservative splitter.
 */
export function splitShellSegmentsConservative(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote = '';
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote) {
      current += c;
      if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'") { quote = c; current += c; continue; }
    const two = command.slice(i, i + 2);
    if (two === '&&' || two === '||') { segments.push(current); current = ''; i++; continue; }
    if (/[;|&\r\n]/.test(c)) { segments.push(current); current = ''; continue; }
    current += c;
  }
  segments.push(current);
  return segments.map((s) => s.trim()).filter(Boolean);
}

/**
 * Split one segment into tokens, keeping a quoted span as a single token whose inner spaces survive
 * and whose surrounding quote characters are removed. A backslash stays literal for the same reason
 * as in splitShellSegmentsConservative. Moved verbatim from permissions.ts (A1-17 pins this).
 */
export function tokenizeShellSegmentConservative(segment: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote = '';
  let started = false;
  const push = () => { if (started && current.length > 0) tokens.push(current); current = ''; started = false; };
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i]!;
    if (quote) {
      if (c === quote) { quote = ''; continue; }
      current += c;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; started = true; continue; }
    if (/\s/.test(c)) { push(); continue; }
    current += c;
    started = true;
  }
  push();
  return tokens;
}

/** Map a tool name to the dialect the local backend uses; anything not PowerShell is Bash. */
export function dialectOfTool(tool: string): ShellDialect {
  return tool === 'powershell' ? 'powershell' : 'bash';
}

const PS_SIMPLE_ESCAPES: Record<string, string> = { '0': '\0', a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };

/**
 * Faithful dialect-aware scan. Keeps source positions and empty arguments, resolves PowerShell
 * single-quote doubling and backtick escapes and Bash backslash/single-quote semantics, and tells
 * command separators apart from quotes, escapes and comments. Dynamic or ambiguous constructs set
 * `certain=false` (with a code) so a caller never relaxes a hard gate based on this scan.
 */
export function lexShell(command: string, dialect: ShellDialect): ShellLexResult {
  const powershell = dialect === 'powershell';
  const uncertainties = new Set<string>();
  const segments: LexSegment[] = [];

  let segStart = 0;
  let words: LexWord[] = [];
  let operators: LexOperator[] = [];

  let word = '';
  let wordStart = -1;
  let wordQuoted = false;
  let wordDynamic = false;
  let wordStarted = false;

  const note = (code: string) => uncertainties.add(code);

  const flushWord = (end: number) => {
    if (!wordStarted) return;
    words.push({ value: word, start: wordStart, end, quoted: wordQuoted, empty: word.length === 0, dynamic: wordDynamic });
    word = '';
    wordStart = -1;
    wordQuoted = false;
    wordDynamic = false;
    wordStarted = false;
  };

  const endSegment = (end: number, separator: string | null) => {
    flushWord(end);
    const text = command.slice(segStart, end);
    if (text.trim().length > 0 || words.length > 0 || operators.length > 0) {
      segments.push({ text, start: segStart, end, words, operators, separator });
    }
    words = [];
    operators = [];
    segStart = end;
  };

  const beginWord = (index: number) => {
    if (!wordStarted) { wordStarted = true; wordStart = index; }
  };

  /** Consume a balanced $( ... ) / ${ ... } style expansion; marks the word and scan dynamic. */
  const skipBalanced = (index: number, open: string, close: string): number => {
    let depth = 0;
    let i = index;
    for (; i < command.length; i++) {
      const c = command[i]!;
      if (c === open) depth++;
      else if (c === close) { depth--; if (depth === 0) return i + 1; }
    }
    note('unbalanced-expansion');
    return command.length;
  };

  /** Consume a `$name` / `${...}` / `$(...)` expansion starting at `$`; returns the index after it. */
  const skipDollar = (index: number): number => {
    note('expansion');
    wordDynamic = true;
    const next = command[index + 1];
    if (next === '(') return skipBalanced(index + 1, '(', ')');
    if (next === '{') return skipBalanced(index + 1, '{', '}');
    let i = index + 1;
    while (i < command.length && /[\w:]/.test(command[i]!)) i++;
    return i;
  };

  let i = 0;
  while (i < command.length) {
    const c = command[i]!;

    // Whitespace separates words but never ends a segment.
    if (/\s/.test(c) && c !== '\n' && c !== '\r') {
      flushWord(i);
      i++;
      continue;
    }

    // Newlines are command separators in both dialects.
    if (c === '\n' || c === '\r') {
      const sep = c === '\r' && command[i + 1] === '\n' ? '\r\n' : c;
      endSegment(i, sep);
      i += sep.length;
      segStart = i;
      continue;
    }

    // Comments: PowerShell block <# ... #>, then line comments starting at a word boundary.
    if (powershell && c === '<' && command[i + 1] === '#') {
      flushWord(i);
      const close = command.indexOf('#>', i + 2);
      if (close < 0) { note('unterminated-block-comment'); i = command.length; }
      else i = close + 2;
      continue;
    }
    if (c === '#' && !wordStarted) {
      // A line comment runs to the end of the line; the newline still ends the segment.
      let j = i;
      while (j < command.length && command[j] !== '\n' && command[j] !== '\r') j++;
      i = j;
      continue;
    }

    // Command separators (outside quotes). && and || are two characters.
    const two = command.slice(i, i + 2);
    if (two === '&&' || two === '||') { endSegment(i, two); i += 2; segStart = i; continue; }
    if (c === ';' || c === '|' || c === '&') {
      // PowerShell call operator `& name` at the start of a segment is a wrapper, not a separator.
      if (powershell && c === '&' && !wordStarted && words.length === 0 && operators.length === 0) {
        beginWord(i);
        word += c;
        i++;
        continue;
      }
      // `2>&1`, `&>`, `&>>`: an ampersand attached to a redirection is part of the operator, not a separator.
      const prev = operators[operators.length - 1];
      if (c === '&' && (command[i + 1] === '>' || (prev && prev.end === i && prev.text.endsWith('>')))) {
        let opStart = i;
        if (prev && prev.end === i && /^[<>]+$/.test(prev.text)) {
          // Merge the redirection just scanned (`>` in `2>&1`) and its leading fd digits into one operator.
          operators.pop();
          opStart = prev.start;
          const fd = words[words.length - 1];
          if (fd && fd.end === prev.start && !fd.quoted && /^\d+$/.test(fd.value)) { words.pop(); opStart = fd.start; }
        } else if (wordStarted && /^\d+$/.test(word)) {
          opStart = wordStart;
          word = ''; wordStart = -1; wordQuoted = false; wordDynamic = false; wordStarted = false;
        } else {
          flushWord(i);
        }
        let j = i + 1;
        while (j < command.length && command[j] === '>') j++;
        while (j < command.length && /\d/.test(command[j]!)) j++;
        operators.push({ text: command.slice(opStart, j), start: opStart, end: j });
        i = j;
        continue;
      }
      endSegment(i, c);
      i++;
      segStart = i;
      continue;
    }

    // Grouping / script blocks / subshells can execute arbitrary code: never treat as certain.
    if (c === '(' || c === ')' || c === '{' || c === '}') {
      note('executable-group');
      flushWord(i);
      operators.push({ text: c, start: i, end: i + 1 });
      i++;
      continue;
    }

    // Redirection operators are recorded but do not end a segment; the target stays a word.
    if (c === '>' || c === '<') {
      flushWord(i);
      let j = i;
      if (powershell && command[j + 1] === '>') j++;
      else if (!powershell && command[j + 1] === '>') j++;
      if (!powershell && command[i + 1] === '(') { note('process-substitution'); }
      operators.push({ text: command.slice(i, j + 1), start: i, end: j + 1 });
      i = j + 1;
      continue;
    }

    // PowerShell here-strings are multi-line and ambiguous for this scanner.
    if (powershell && c === '@' && (command[i + 1] === "'" || command[i + 1] === '"')) {
      note('here-string');
      beginWord(i);
      wordDynamic = true;
      const quoteChar = command[i + 1]!;
      const terminator = quoteChar === "'" ? "'@" : '"@';
      const close = command.indexOf(terminator, i + 2);
      const end = close < 0 ? command.length : close + 2;
      word += command.slice(i, end);
      if (close < 0) note('unterminated-here-string');
      i = end;
      continue;
    }

    // Bash heredoc / process substitution introduce dynamic or multi-line content.
    if (!powershell && c === '<' && command[i + 1] === '<') { note('heredoc'); }

    // Single-quoted strings.
    if (c === "'") {
      beginWord(i);
      wordQuoted = true;
      let j = i + 1;
      let value = '';
      if (powershell) {
        // PowerShell doubles a single quote to embed one literally; the span ends at an un-doubled quote.
        while (j < command.length) {
          if (command[j] === "'") {
            if (command[j + 1] === "'") { value += "'"; j += 2; continue; }
            break;
          }
          value += command[j];
          j++;
        }
      } else {
        // Bash single quotes are fully literal; no escape exists inside them.
        while (j < command.length && command[j] !== "'") { value += command[j]; j++; }
      }
      if (j >= command.length) { note('unterminated-quote'); word += command.slice(i); i = command.length; continue; }
      word += value;
      i = j + 1;
      continue;
    }

    // Double-quoted strings.
    if (c === '"') {
      beginWord(i);
      wordQuoted = true;
      let j = i + 1;
      let value = '';
      while (j < command.length) {
        const ch = command[j]!;
        if (ch === '"') break;
        if (powershell) {
          if (ch === '`' && j + 1 < command.length) {
            const esc = command[j + 1]!;
            value += PS_SIMPLE_ESCAPES[esc] ?? esc;
            j += 2;
            continue;
          }
          if (ch === '$') {
            const after = skipDollar(j);
            value += command.slice(j, after);
            j = after;
            continue;
          }
          value += ch;
          j++;
        } else {
          if (ch === '\\' && j + 1 < command.length && /[$`"\\\n]/.test(command[j + 1]!)) {
            value += command[j + 1] === '\n' ? '' : command[j + 1];
            j += 2;
            continue;
          }
          if (ch === '$') {
            const after = skipDollar(j);
            value += command.slice(j, after);
            j = after;
            continue;
          }
          if (ch === '`') {
            note('expansion');
            wordDynamic = true;
            const close = command.indexOf('`', j + 1);
            const end = close < 0 ? command.length : close + 1;
            if (close < 0) note('unterminated-backtick');
            value += command.slice(j, end);
            j = end;
            continue;
          }
          value += ch;
          j++;
        }
      }
      if (j >= command.length) { note('unterminated-quote'); word += command.slice(i); i = command.length; continue; }
      word += value;
      i = j + 1;
      continue;
    }

    // Smart quotes are not real shell quotes; flag them rather than silently reinterpreting.
    if (/[‘’“”]/.test(c)) {
      note('smart-quote');
      beginWord(i);
      word += c;
      i++;
      continue;
    }

    // Backtick escape (PowerShell) outside quotes.
    if (powershell && c === '`') {
      beginWord(i);
      if (i + 1 >= command.length) { note('dangling-escape'); word += c; i++; continue; }
      const esc = command[i + 1]!;
      if (esc === '\n' || esc === '\r') { i += 2; continue; } // line continuation
      word += PS_SIMPLE_ESCAPES[esc] ?? esc;
      i += 2;
      continue;
    }

    // Backslash escape (Bash) outside quotes; literal in PowerShell (Windows paths).
    if (!powershell && c === '\\') {
      beginWord(i);
      if (i + 1 >= command.length) { note('dangling-escape'); word += c; i++; continue; }
      const esc = command[i + 1]!;
      if (esc === '\n') { i += 2; continue; } // line continuation
      word += esc;
      i += 2;
      continue;
    }

    // Dollar expansion outside quotes (dynamic head when it begins a segment).
    if (c === '$') {
      beginWord(i);
      if (words.length === 0 && word.length === 0) note('dynamic-head');
      const after = skipDollar(i);
      word += command.slice(i, after);
      i = after;
      continue;
    }

    // Bash backtick command substitution outside quotes.
    if (!powershell && c === '`') {
      note('expansion');
      beginWord(i);
      wordDynamic = true;
      const close = command.indexOf('`', i + 1);
      const end = close < 0 ? command.length : close + 1;
      if (close < 0) note('unterminated-backtick');
      word += command.slice(i, end);
      i = end;
      continue;
    }

    // Ordinary character.
    beginWord(i);
    word += c;
    i++;
  }

  endSegment(command.length, null);

  return { dialect, segments, certain: uncertainties.size === 0, uncertainties: [...uncertainties] };
}
