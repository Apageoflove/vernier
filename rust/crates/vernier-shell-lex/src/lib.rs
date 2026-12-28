//! Rust port of `src/chat/shell-lex.ts`, kept behaviourally identical to the TypeScript source.
//!
//! # Character model
//!
//! JavaScript strings are sequences of UTF-16 code units, and every index, span and slice in the
//! TypeScript implementation counts code units. To stay byte-for-byte compatible the core API here
//! takes `&[u16]` and returns `Vec<u16>`; lone surrogates pass through untouched (no U+FFFD
//! replacement, no panic). `*_str` helpers are provided for callers that hold well-formed `&str`.
//!
//! # Two layers (same as the TypeScript file)
//!
//! * [`split_shell_segments_conservative`] / [`tokenize_shell_segment_conservative`] are the
//!   deliberately conservative helpers the permission hard gate relies on. They are transcribed
//!   line by line; nothing here may parse more cleverly than the original.
//! * [`lex_shell`] is the advisory, dialect-aware scan. Whenever a construct is dynamic or
//!   ambiguous `certain` is false and callers must fall back to the conservative path.
//!
//! # Behaviour that is transcribed on purpose, not "fixed"
//!
//! * The Bash heredoc branch is unreachable: it sits after the redirection branch, which always
//!   `continue`s. The dead branch is kept so the control flow matches the source one to one.
//! * `dialect` in the result echoes whatever the caller passed; only the exact string
//!   `powershell` selects PowerShell semantics, everything else is scanned as Bash.
//! * A line continuation calls `beginWord` first, so it can yield an unquoted word with an empty
//!   value. A PowerShell backtick followed by `\r\n` skips two code units only; the remaining
//!   `\n` then ends the segment.
//! * U+2028 / U+2029 are `\s` but neither `\n` nor `\r`: they split words, never segments.
//! * A lone `\r` is a separator of its own (`"\r"`), in addition to the seven documented ones.
//! * `uncertainties` keeps first-insertion order (JS `Set` semantics).
//! * Out-of-range indexing behaves like JS `undefined`: it compares unequal to every character.

#![forbid(unsafe_code)]

mod isolation;
pub use isolation::ShellPolicy;

const fn unit(c: u8) -> u16 {
    c as u16
}

const LF: u16 = unit(b'\n');
const CR: u16 = unit(b'\r');
const SQ: u16 = unit(b'\'');
const DQ: u16 = unit(b'"');
const AMP: u16 = unit(b'&');
const PIPE: u16 = unit(b'|');
const SEMI: u16 = unit(b';');
const HASH: u16 = unit(b'#');
const LT: u16 = unit(b'<');
const GT: u16 = unit(b'>');
const AT: u16 = unit(b'@');
const DOLLAR: u16 = unit(b'$');
const BACKTICK: u16 = unit(b'`');
const BACKSLASH: u16 = unit(b'\\');
const LPAREN: u16 = unit(b'(');
const RPAREN: u16 = unit(b')');
const LBRACE: u16 = unit(b'{');
const RBRACE: u16 = unit(b'}');
const COLON: u16 = unit(b':');

/// JS `/\s/` (non-unicode mode). `String.prototype.trim` strips exactly the same set.
fn is_js_space(c: u16) -> bool {
    matches!(
        c,
        0x0009..=0x000D
            | 0x0020
            | 0x00A0
            | 0x1680
            | 0x2000..=0x200A
            | 0x2028
            | 0x2029
            | 0x202F
            | 0x205F
            | 0x3000
            | 0xFEFF
    )
}

/// JS `/\d/`: ASCII digits only.
fn is_js_digit(c: u16) -> bool {
    (0x30..=0x39).contains(&c)
}

/// JS `/\w/` (non-unicode mode): `[A-Za-z0-9_]`.
fn is_js_word(c: u16) -> bool {
    is_js_digit(c) || (0x41..=0x5A).contains(&c) || (0x61..=0x7A).contains(&c) || c == 0x5F
}

/// JS `/^\d+$/.test(s)`.
fn is_all_digits(s: &[u16]) -> bool {
    !s.is_empty() && s.iter().all(|&c| is_js_digit(c))
}

/// JS `String.prototype.trim`.
fn js_trim(s: &[u16]) -> &[u16] {
    let mut start = 0;
    let mut end = s.len();
    while start < end && is_js_space(s[start]) {
        start += 1;
    }
    while end > start && is_js_space(s[end - 1]) {
        end -= 1;
    }
    &s[start..end]
}

/// JS `s.slice(start, end)` for non-negative arguments: both ends are clamped, never panics.
fn js_slice(s: &[u16], start: usize, end: usize) -> &[u16] {
    let end = end.min(s.len());
    let start = start.min(end);
    &s[start..end]
}

/// JS `s.indexOf(needle, from)` for a non-empty needle and a non-negative `from`.
fn js_index_of(s: &[u16], needle: &[u16], from: usize) -> Option<usize> {
    if needle.is_empty() || needle.len() > s.len() {
        return None;
    }
    let last = s.len() - needle.len();
    let mut i = from;
    while i <= last {
        if s[i..i + needle.len()] == *needle {
            return Some(i);
        }
        i += 1;
    }
    None
}

/// `PS_SIMPLE_ESCAPES[esc] ?? esc`. Keys are single code units, so no prototype key can match.
fn ps_escape(esc: u16) -> u16 {
    match esc {
        0x30 => 0x00, // '0'
        0x61 => 0x07, // 'a'
        0x62 => 0x08, // 'b'
        0x66 => 0x0C, // 'f'
        0x6E => 0x0A, // 'n'
        0x72 => 0x0D, // 'r'
        0x74 => 0x09, // 't'
        0x76 => 0x0B, // 'v'
        other => other,
    }
}

/// Split a command into segments on shell separators that are not inside a quoted span.
///
/// Transcription of `splitShellSegmentsConservative`: a backslash is NOT an escape, an escaped
/// quote closes the span early, and the result is trimmed with empty segments dropped.
pub fn split_shell_segments_conservative(command: &[u16]) -> Vec<Vec<u16>> {
    let mut segments: Vec<Vec<u16>> = Vec::new();
    let mut current: Vec<u16> = Vec::new();
    let mut quote: Option<u16> = None;
    let mut i = 0;
    while i < command.len() {
        let c = command[i];
        if let Some(q) = quote {
            current.push(c);
            if c == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if c == DQ || c == SQ {
            quote = Some(c);
            current.push(c);
            i += 1;
            continue;
        }
        let next = command.get(i + 1).copied();
        if (c == AMP && next == Some(AMP)) || (c == PIPE && next == Some(PIPE)) {
            segments.push(std::mem::take(&mut current));
            i += 2;
            continue;
        }
        if c == SEMI || c == PIPE || c == AMP || c == CR || c == LF {
            segments.push(std::mem::take(&mut current));
            i += 1;
            continue;
        }
        current.push(c);
        i += 1;
    }
    segments.push(current);
    segments
        .iter()
        .map(|s| js_trim(s).to_vec())
        .filter(|s| !s.is_empty())
        .collect()
}

/// Split one segment into tokens; a quoted span is one token with its quote characters removed.
///
/// Transcription of `tokenizeShellSegmentConservative`: backslash stays literal, and a token
/// that is started but empty (`''`) is dropped.
pub fn tokenize_shell_segment_conservative(segment: &[u16]) -> Vec<Vec<u16>> {
    let mut tokens: Vec<Vec<u16>> = Vec::new();
    let mut current: Vec<u16> = Vec::new();
    let mut quote: Option<u16> = None;
    let mut started = false;
    for &c in segment {
        if let Some(q) = quote {
            if c == q {
                quote = None;
                continue;
            }
            current.push(c);
            continue;
        }
        if c == DQ || c == SQ {
            quote = Some(c);
            started = true;
            continue;
        }
        if is_js_space(c) {
            if started && !current.is_empty() {
                tokens.push(std::mem::take(&mut current));
            }
            current.clear();
            started = false;
            continue;
        }
        current.push(c);
        started = true;
    }
    if started && !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

/// The two dialects the local execution backend defaults to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShellDialect {
    PowerShell,
    Bash,
}

impl ShellDialect {
    /// The exact string the TypeScript side uses.
    pub fn as_str(self) -> &'static str {
        match self {
            ShellDialect::PowerShell => "powershell",
            ShellDialect::Bash => "bash",
        }
    }
}

fn is_powershell_literal(s: &[u16]) -> bool {
    s.iter().copied().eq("powershell".encode_utf16())
}

/// Map a tool name to its dialect; anything that is not exactly `powershell` is Bash.
pub fn dialect_of_tool(tool: &[u16]) -> ShellDialect {
    if is_powershell_literal(tool) {
        ShellDialect::PowerShell
    } else {
        ShellDialect::Bash
    }
}

/// The separator that ended a segment. `Cr` (a lone `\r`) exists in the TypeScript behaviour even
/// though its doc comment lists only the other seven.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Separator {
    Semicolon,
    Pipe,
    AndAnd,
    OrOr,
    Ampersand,
    Lf,
    Cr,
    CrLf,
}

impl Separator {
    pub fn as_str(self) -> &'static str {
        match self {
            Separator::Semicolon => ";",
            Separator::Pipe => "|",
            Separator::AndAnd => "&&",
            Separator::OrOr => "||",
            Separator::Ampersand => "&",
            Separator::Lf => "\n",
            Separator::Cr => "\r",
            Separator::CrLf => "\r\n",
        }
    }
}

/// Stable codes describing why a scan is not certain.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Uncertainty {
    UnbalancedExpansion,
    Expansion,
    UnterminatedBlockComment,
    ExecutableGroup,
    ProcessSubstitution,
    HereString,
    UnterminatedHereString,
    /// Never produced: the branch that notes it is unreachable in the TypeScript source too.
    Heredoc,
    UnterminatedQuote,
    UnterminatedBacktick,
    SmartQuote,
    DanglingEscape,
    DynamicHead,
}

impl Uncertainty {
    pub fn as_str(self) -> &'static str {
        match self {
            Uncertainty::UnbalancedExpansion => "unbalanced-expansion",
            Uncertainty::Expansion => "expansion",
            Uncertainty::UnterminatedBlockComment => "unterminated-block-comment",
            Uncertainty::ExecutableGroup => "executable-group",
            Uncertainty::ProcessSubstitution => "process-substitution",
            Uncertainty::HereString => "here-string",
            Uncertainty::UnterminatedHereString => "unterminated-here-string",
            Uncertainty::Heredoc => "heredoc",
            Uncertainty::UnterminatedQuote => "unterminated-quote",
            Uncertainty::UnterminatedBacktick => "unterminated-backtick",
            Uncertainty::SmartQuote => "smart-quote",
            Uncertainty::DanglingEscape => "dangling-escape",
            Uncertainty::DynamicHead => "dynamic-head",
        }
    }
}

/// One argument word: decoded value plus the half-open source span `[start, end)` in code units.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LexWord {
    pub value: Vec<u16>,
    pub start: usize,
    pub end: usize,
    pub quoted: bool,
    pub empty: bool,
    pub dynamic: bool,
}

/// A redirection/grouping token that is neither a separator nor an argument word.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LexOperator {
    pub text: Vec<u16>,
    pub start: usize,
    pub end: usize,
}

/// One command segment with its words and operators.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LexSegment {
    pub text: Vec<u16>,
    pub start: usize,
    pub end: usize,
    pub words: Vec<LexWord>,
    pub operators: Vec<LexOperator>,
    /// `None` when the segment ran to the end of input.
    pub separator: Option<Separator>,
}

/// Result of [`lex_shell`]. `certain == false` means the caller must keep the conservative path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShellLexResult {
    /// Echo of the dialect string the caller passed, unchanged.
    pub dialect: Vec<u16>,
    pub segments: Vec<LexSegment>,
    pub certain: bool,
    /// First-insertion order, no duplicates.
    pub uncertainties: Vec<Uncertainty>,
}

/// Scanner state; the methods mirror the closures inside the TypeScript `lexShell`.
struct Lexer<'a> {
    command: &'a [u16],
    uncertainties: Vec<Uncertainty>,
    segments: Vec<LexSegment>,
    seg_start: usize,
    words: Vec<LexWord>,
    operators: Vec<LexOperator>,
    word: Vec<u16>,
    /// Only meaningful while `word_started` is true (the TypeScript side stores -1 otherwise).
    word_start: usize,
    word_quoted: bool,
    word_dynamic: bool,
    word_started: bool,
}

impl Lexer<'_> {
    /// `Set.add`: linear de-duplication keeps first-insertion order (at most 13 codes).
    fn note(&mut self, code: Uncertainty) {
        if !self.uncertainties.contains(&code) {
            self.uncertainties.push(code);
        }
    }

    fn reset_word(&mut self) {
        self.word = Vec::new();
        self.word_start = 0;
        self.word_quoted = false;
        self.word_dynamic = false;
        self.word_started = false;
    }

    fn flush_word(&mut self, end: usize) {
        if !self.word_started {
            return;
        }
        let value = std::mem::take(&mut self.word);
        let empty = value.is_empty();
        self.words.push(LexWord {
            value,
            start: self.word_start,
            end,
            quoted: self.word_quoted,
            empty,
            dynamic: self.word_dynamic,
        });
        self.reset_word();
    }

    fn end_segment(&mut self, end: usize, separator: Option<Separator>) {
        self.flush_word(end);
        let text = js_slice(self.command, self.seg_start, end);
        if !js_trim(text).is_empty() || !self.words.is_empty() || !self.operators.is_empty() {
            self.segments.push(LexSegment {
                text: text.to_vec(),
                start: self.seg_start,
                end,
                words: std::mem::take(&mut self.words),
                operators: std::mem::take(&mut self.operators),
                separator,
            });
        }
        self.words = Vec::new();
        self.operators = Vec::new();
        self.seg_start = end;
    }

    fn begin_word(&mut self, index: usize) {
        if !self.word_started {
            self.word_started = true;
            self.word_start = index;
        }
    }

    /// Consume a balanced `( ... )` / `{ ... }` run starting at `index`. A close seen before any
    /// open drives the depth negative and never returns early, exactly like the source.
    fn skip_balanced(&mut self, index: usize, open: u16, close: u16) -> usize {
        let mut depth: i64 = 0;
        let mut i = index;
        while i < self.command.len() {
            let c = self.command[i];
            if c == open {
                depth += 1;
            } else if c == close {
                depth -= 1;
                if depth == 0 {
                    return i + 1;
                }
            }
            i += 1;
        }
        self.note(Uncertainty::UnbalancedExpansion);
        self.command.len()
    }

    /// Consume a `$name` / `${...}` / `$(...)` expansion starting at `$`.
    fn skip_dollar(&mut self, index: usize) -> usize {
        self.note(Uncertainty::Expansion);
        self.word_dynamic = true;
        let next = self.command.get(index + 1).copied();
        if next == Some(LPAREN) {
            return self.skip_balanced(index + 1, LPAREN, RPAREN);
        }
        if next == Some(LBRACE) {
            return self.skip_balanced(index + 1, LBRACE, RBRACE);
        }
        let mut i = index + 1;
        while i < self.command.len() && (is_js_word(self.command[i]) || self.command[i] == COLON) {
            i += 1;
        }
        i
    }
}

/// Faithful dialect-aware scan; transcription of the TypeScript `lexShell`.
///
/// `dialect` is echoed into the result. Only the exact string `powershell` selects PowerShell
/// semantics; any other value is scanned with Bash semantics.
// The two `>` look-ahead arms are identical in the source; they are kept as two arms on purpose.
#[allow(clippy::if_same_then_else)]
pub fn lex_shell(command: &[u16], dialect: &[u16]) -> ShellLexResult {
    let powershell = is_powershell_literal(dialect);
    let n = command.len();
    let mut lx = Lexer {
        command,
        uncertainties: Vec::new(),
        segments: Vec::new(),
        seg_start: 0,
        words: Vec::new(),
        operators: Vec::new(),
        word: Vec::new(),
        word_start: 0,
        word_quoted: false,
        word_dynamic: false,
        word_started: false,
    };

    let mut i = 0;
    while i < n {
        let c = command[i];
        // `command[i + 1]`: `None` plays the role of JS `undefined`.
        let next = command.get(i + 1).copied();

        // Whitespace separates words but never ends a segment.
        if is_js_space(c) && c != LF && c != CR {
            lx.flush_word(i);
            i += 1;
            continue;
        }

        // Newlines are command separators in both dialects.
        if c == LF || c == CR {
            let (sep, len) = if c == CR && next == Some(LF) {
                (Separator::CrLf, 2)
            } else if c == LF {
                (Separator::Lf, 1)
            } else {
                (Separator::Cr, 1)
            };
            lx.end_segment(i, Some(sep));
            i += len;
            lx.seg_start = i;
            continue;
        }

        // Comments: PowerShell block <# ... #>, then line comments starting at a word boundary.
        if powershell && c == LT && next == Some(HASH) {
            lx.flush_word(i);
            match js_index_of(command, &[HASH, GT], i + 2) {
                None => {
                    lx.note(Uncertainty::UnterminatedBlockComment);
                    i = n;
                }
                Some(close) => i = close + 2,
            }
            continue;
        }
        if c == HASH && !lx.word_started {
            let mut j = i;
            while j < n && command[j] != LF && command[j] != CR {
                j += 1;
            }
            i = j;
            continue;
        }

        // Command separators (outside quotes). && and || are two characters.
        if c == AMP && next == Some(AMP) {
            lx.end_segment(i, Some(Separator::AndAnd));
            i += 2;
            lx.seg_start = i;
            continue;
        }
        if c == PIPE && next == Some(PIPE) {
            lx.end_segment(i, Some(Separator::OrOr));
            i += 2;
            lx.seg_start = i;
            continue;
        }
        if c == SEMI || c == PIPE || c == AMP {
            // PowerShell call operator `& name` at the start of a segment is a wrapper.
            if powershell
                && c == AMP
                && !lx.word_started
                && lx.words.is_empty()
                && lx.operators.is_empty()
            {
                lx.begin_word(i);
                lx.word.push(c);
                i += 1;
                continue;
            }
            // `2>&1`, `&>`, `&>>`: an ampersand attached to a redirection is part of the operator.
            // prev = (start, adjacent, endsWith('>'), /^[<>]+$/)
            let prev = lx.operators.last().map(|p| {
                (
                    p.start,
                    p.end == i,
                    p.text.last() == Some(&GT),
                    !p.text.is_empty() && p.text.iter().all(|&t| t == LT || t == GT),
                )
            });
            let prev_attached = matches!(prev, Some((_, true, true, _)));
            if c == AMP && (next == Some(GT) || prev_attached) {
                let mut op_start = i;
                if let Some((prev_start, true, _, true)) = prev {
                    // Merge the redirection just scanned and its leading fd digits.
                    lx.operators.pop();
                    op_start = prev_start;
                    let fd = lx
                        .words
                        .last()
                        .filter(|fd| fd.end == prev_start && !fd.quoted && is_all_digits(&fd.value))
                        .map(|fd| fd.start);
                    if let Some(fd_start) = fd {
                        lx.words.pop();
                        op_start = fd_start;
                    }
                } else if lx.word_started && is_all_digits(&lx.word) {
                    op_start = lx.word_start;
                    lx.reset_word();
                } else {
                    lx.flush_word(i);
                }
                let mut j = i + 1;
                while j < n && command[j] == GT {
                    j += 1;
                }
                while j < n && is_js_digit(command[j]) {
                    j += 1;
                }
                lx.operators.push(LexOperator {
                    text: js_slice(command, op_start, j).to_vec(),
                    start: op_start,
                    end: j,
                });
                i = j;
                continue;
            }
            let sep = if c == SEMI {
                Separator::Semicolon
            } else if c == PIPE {
                Separator::Pipe
            } else {
                Separator::Ampersand
            };
            lx.end_segment(i, Some(sep));
            i += 1;
            lx.seg_start = i;
            continue;
        }

        // Grouping / script blocks / subshells can execute arbitrary code: never certain.
        if c == LPAREN || c == RPAREN || c == LBRACE || c == RBRACE {
            lx.note(Uncertainty::ExecutableGroup);
            lx.flush_word(i);
            lx.operators.push(LexOperator {
                text: vec![c],
                start: i,
                end: i + 1,
            });
            i += 1;
            continue;
        }

        // Redirection operators are recorded but do not end a segment; the target stays a word.
        if c == GT || c == LT {
            lx.flush_word(i);
            let mut j = i;
            if powershell && next == Some(GT) {
                j += 1;
            } else if !powershell && next == Some(GT) {
                j += 1;
            }
            if !powershell && next == Some(LPAREN) {
                lx.note(Uncertainty::ProcessSubstitution);
            }
            lx.operators.push(LexOperator {
                text: js_slice(command, i, j + 1).to_vec(),
                start: i,
                end: j + 1,
            });
            i = j + 1;
            continue;
        }

        // PowerShell here-strings are multi-line and ambiguous for this scanner.
        if powershell && c == AT && (next == Some(SQ) || next == Some(DQ)) {
            lx.note(Uncertainty::HereString);
            lx.begin_word(i);
            lx.word_dynamic = true;
            let quote_char = if next == Some(SQ) { SQ } else { DQ };
            let close = js_index_of(command, &[quote_char, AT], i + 2);
            let end = match close {
                None => n,
                Some(close) => close + 2,
            };
            lx.word.extend_from_slice(js_slice(command, i, end));
            if close.is_none() {
                lx.note(Uncertainty::UnterminatedHereString);
            }
            i = end;
            continue;
        }

        // Dead code, transcribed on purpose: `c == '<'` was consumed by the redirection branch
        // above, which always continues, so this note can never fire (same as the source).
        if !powershell && c == LT && next == Some(LT) {
            lx.note(Uncertainty::Heredoc);
        }

        // Single-quoted strings.
        if c == SQ {
            lx.begin_word(i);
            lx.word_quoted = true;
            let mut j = i + 1;
            let mut value: Vec<u16> = Vec::new();
            if powershell {
                // A doubled single quote embeds one literally; the span ends at an un-doubled one.
                while j < n {
                    if command[j] == SQ {
                        if command.get(j + 1) == Some(&SQ) {
                            value.push(SQ);
                            j += 2;
                            continue;
                        }
                        break;
                    }
                    value.push(command[j]);
                    j += 1;
                }
            } else {
                // Bash single quotes are fully literal.
                while j < n && command[j] != SQ {
                    value.push(command[j]);
                    j += 1;
                }
            }
            if j >= n {
                lx.note(Uncertainty::UnterminatedQuote);
                lx.word.extend_from_slice(js_slice(command, i, n));
                i = n;
                continue;
            }
            lx.word.extend_from_slice(&value);
            i = j + 1;
            continue;
        }

        // Double-quoted strings.
        if c == DQ {
            lx.begin_word(i);
            lx.word_quoted = true;
            let mut j = i + 1;
            let mut value: Vec<u16> = Vec::new();
            while j < n {
                let ch = command[j];
                if ch == DQ {
                    break;
                }
                if powershell {
                    if ch == BACKTICK && j + 1 < n {
                        value.push(ps_escape(command[j + 1]));
                        j += 2;
                        continue;
                    }
                    if ch == DOLLAR {
                        let after = lx.skip_dollar(j);
                        value.extend_from_slice(js_slice(command, j, after));
                        j = after;
                        continue;
                    }
                    value.push(ch);
                    j += 1;
                } else {
                    if ch == BACKSLASH
                        && j + 1 < n
                        && matches!(command[j + 1], DOLLAR | BACKTICK | DQ | BACKSLASH | LF)
                    {
                        if command[j + 1] != LF {
                            value.push(command[j + 1]);
                        }
                        j += 2;
                        continue;
                    }
                    if ch == DOLLAR {
                        let after = lx.skip_dollar(j);
                        value.extend_from_slice(js_slice(command, j, after));
                        j = after;
                        continue;
                    }
                    if ch == BACKTICK {
                        lx.note(Uncertainty::Expansion);
                        lx.word_dynamic = true;
                        let close = js_index_of(command, &[BACKTICK], j + 1);
                        let end = match close {
                            None => n,
                            Some(close) => close + 1,
                        };
                        if close.is_none() {
                            lx.note(Uncertainty::UnterminatedBacktick);
                        }
                        value.extend_from_slice(js_slice(command, j, end));
                        j = end;
                        continue;
                    }
                    value.push(ch);
                    j += 1;
                }
            }
            if j >= n {
                lx.note(Uncertainty::UnterminatedQuote);
                lx.word.extend_from_slice(js_slice(command, i, n));
                i = n;
                continue;
            }
            lx.word.extend_from_slice(&value);
            i = j + 1;
            continue;
        }

        // Smart quotes are not real shell quotes; flag them rather than reinterpreting.
        if matches!(c, 0x2018 | 0x2019 | 0x201C | 0x201D) {
            lx.note(Uncertainty::SmartQuote);
            lx.begin_word(i);
            lx.word.push(c);
            i += 1;
            continue;
        }

        // Backtick escape (PowerShell) outside quotes.
        if powershell && c == BACKTICK {
            lx.begin_word(i);
            let Some(esc) = next else {
                lx.note(Uncertainty::DanglingEscape);
                lx.word.push(c);
                i += 1;
                continue;
            };
            if esc == LF || esc == CR {
                // Line continuation: two code units only, even for `\r\n`.
                i += 2;
                continue;
            }
            lx.word.push(ps_escape(esc));
            i += 2;
            continue;
        }

        // Backslash escape (Bash) outside quotes; literal in PowerShell (Windows paths).
        if !powershell && c == BACKSLASH {
            lx.begin_word(i);
            let Some(esc) = next else {
                lx.note(Uncertainty::DanglingEscape);
                lx.word.push(c);
                i += 1;
                continue;
            };
            if esc == LF {
                i += 2;
                continue;
            }
            lx.word.push(esc);
            i += 2;
            continue;
        }

        // Dollar expansion outside quotes (dynamic head when it begins a segment).
        if c == DOLLAR {
            lx.begin_word(i);
            if lx.words.is_empty() && lx.word.is_empty() {
                lx.note(Uncertainty::DynamicHead);
            }
            let after = lx.skip_dollar(i);
            lx.word.extend_from_slice(js_slice(command, i, after));
            i = after;
            continue;
        }

        // Bash backtick command substitution outside quotes.
        if !powershell && c == BACKTICK {
            lx.note(Uncertainty::Expansion);
            lx.begin_word(i);
            lx.word_dynamic = true;
            let close = js_index_of(command, &[BACKTICK], i + 1);
            let end = match close {
                None => n,
                Some(close) => close + 1,
            };
            if close.is_none() {
                lx.note(Uncertainty::UnterminatedBacktick);
            }
            lx.word.extend_from_slice(js_slice(command, i, end));
            i = end;
            continue;
        }

        // Ordinary character.
        lx.begin_word(i);
        lx.word.push(c);
        i += 1;
    }

    lx.end_segment(n, None);

    ShellLexResult {
        dialect: dialect.to_vec(),
        segments: lx.segments,
        certain: lx.uncertainties.is_empty(),
        uncertainties: lx.uncertainties,
    }
}

fn to_units(s: &str) -> Vec<u16> {
    s.encode_utf16().collect()
}

/// `&str` convenience for [`split_shell_segments_conservative`].
pub fn split_shell_segments_conservative_str(command: &str) -> Vec<Vec<u16>> {
    split_shell_segments_conservative(&to_units(command))
}

/// `&str` convenience for [`tokenize_shell_segment_conservative`].
pub fn tokenize_shell_segment_conservative_str(segment: &str) -> Vec<Vec<u16>> {
    tokenize_shell_segment_conservative(&to_units(segment))
}

/// `&str` convenience for [`dialect_of_tool`].
pub fn dialect_of_tool_str(tool: &str) -> ShellDialect {
    dialect_of_tool(&to_units(tool))
}

/// `&str` convenience for [`lex_shell`]. Spans are still UTF-16 code unit offsets.
pub fn lex_shell_str(command: &str, dialect: &str) -> ShellLexResult {
    lex_shell(&to_units(command), &to_units(dialect))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &[u16]) -> String {
        String::from_utf16(v).unwrap()
    }

    #[test]
    fn js_helpers_follow_js_semantics() {
        assert_eq!(js_slice(&[1, 2, 3], 2, 9), &[3]);
        assert_eq!(js_slice(&[1, 2, 3], 7, 9), &[] as &[u16]);
        assert_eq!(js_index_of(&[1, 2, 3, 2, 3], &[2, 3], 2), Some(3));
        assert_eq!(js_index_of(&[1, 2], &[2, 3], 0), None);
        assert_eq!(js_index_of(&[1, 2], &[2], 9), None);
        assert_eq!(js_trim(&[0xFEFF, 0x2028, 0x41, 0x3000]), &[0x41]);
        assert!(!is_js_space(0x0085) && !is_js_space(0x200B) && !is_js_space(0x180E));
        assert!(!is_js_digit(0x0660) && !is_js_word(0x00E9));
    }

    #[test]
    fn conservative_helpers_match_pinned_examples() {
        let split = |c: &str| -> Vec<String> {
            split_shell_segments_conservative_str(c)
                .iter()
                .map(|v| s(v))
                .collect()
        };
        let tok = |c: &str| -> Vec<String> {
            tokenize_shell_segment_conservative_str(c)
                .iter()
                .map(|v| s(v))
                .collect()
        };
        assert_eq!(split(r#"echo "a && b""#), [r#"echo "a && b""#]);
        assert_eq!(split("a && b"), ["a", "b"]);
        assert_eq!(split("a\r\nb"), ["a", "b"]);
        assert_eq!(tok(r#"python -c "a b c""#), ["python", "-c", "a b c"]);
        assert_eq!(tok(r"cat C:\x\y.txt"), ["cat", r"C:\x\y.txt"]);
        assert_eq!(tok("a '' b"), ["a", "b"]);
    }

    #[test]
    fn lex_shell_keeps_documented_quirks() {
        // heredoc is unreachable: `<<` is two redirection operators and stays certain.
        let r = lex_shell_str("cat <<EOF", "bash");
        assert!(r.certain);
        assert_eq!(r.segments[0].operators.len(), 2);
        // dialect is echoed; a non-"powershell" value scans as Bash.
        let r = lex_shell_str("a`;b", "PowerShell");
        assert_eq!(s(&r.dialect), "PowerShell");
        assert_eq!(
            r.uncertainties,
            [Uncertainty::Expansion, Uncertainty::UnterminatedBacktick]
        );
        // PowerShell backtick + CRLF skips two units; the leftover LF ends the segment.
        let r = lex_shell_str("a`\r\nb", "powershell");
        assert_eq!(r.segments.len(), 2);
        assert_eq!(r.segments[0].separator, Some(Separator::Lf));
        assert_eq!(
            (r.segments[0].words[0].start, r.segments[0].words[0].end),
            (0, 3)
        );
        // Bash continuation alone yields an unquoted empty word.
        let r = lex_shell_str("\\\n x", "bash");
        let w = &r.segments[0].words[0];
        assert!(w.value.is_empty() && w.empty && !w.quoted);
        // Lone surrogates survive untouched.
        let r = lex_shell(&[0xD800, 0x20, 0xDC00], &to_units("bash"));
        assert_eq!(r.segments[0].words[0].value, [0xD800]);
        assert_eq!(r.segments[0].words[1].value, [0xDC00]);
    }
}
