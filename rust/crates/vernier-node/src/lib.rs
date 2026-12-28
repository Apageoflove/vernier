//! Node-API binding for `vernier-shell-lex`.
//!
//! This crate only converts types; every decision lives in the core crate. Strings cross the
//! boundary as UTF-16 code units (`Utf16String`, i.e. `napi_get_value_string_utf16` /
//! `napi_create_string_utf16`), never through UTF-8 or JSON, so lone surrogates round-trip
//! unchanged and spans keep their JavaScript meaning.
//!
//! The four exports have the same names and shapes as `src/chat/shell-lex.ts`.

use napi::bindgen_prelude::{Array, Utf16String};
use napi_derive::napi;
use vernier_shell_lex as core;
pub mod alignment;
pub mod budget;
pub mod continuation;
pub mod cost;
pub mod index;
pub mod routing;

#[napi]
pub const KERNEL_ABI: u32 = 2;

#[napi]
pub fn context_keep(header: Utf16String, turns: Array<'_>, budget: f64) -> napi::Result<u32> {
    let sizes = (0..turns.len()).map(|i| {
        let turn = turns
            .get::<Utf16String>(i)?
            .ok_or_else(|| napi::Error::from_reason("Missing context turn"))?;
        Ok::<_, napi::Error>(vernier_kernel::context::bytes(&turn))
    });
    Ok(vernier_kernel::context::keep_sizes(&header, sizes, budget as usize)? as u32)
}

#[napi]
pub fn estimate_tokens(text: Utf16String) -> f64 {
    vernier_kernel::context::estimate(&text)
}

#[napi]
pub struct ShellPolicy(core::ShellPolicy);

#[napi]
impl ShellPolicy {
    #[napi(constructor)]
    pub fn new(commands: Vec<String>) -> Self {
        Self(core::ShellPolicy::new(commands))
    }

    #[napi]
    pub fn needs_isolation(&self, command: Utf16String, dialect: Utf16String) -> bool {
        self.0.needs_isolation(&command, &dialect)
    }
}

fn utf16(s: &str) -> Utf16String {
    Utf16String::from(s.encode_utf16().collect::<Vec<u16>>())
}

fn strings(items: Vec<Vec<u16>>) -> Vec<Utf16String> {
    items.into_iter().map(Utf16String::from).collect()
}

// Source offsets are JS string indices; V8 strings are far below 2^32 code units.
fn index(value: usize) -> u32 {
    value as u32
}

#[napi(object)]
pub struct LexWord {
    pub value: Utf16String,
    pub start: u32,
    pub end: u32,
    pub quoted: bool,
    pub empty: bool,
    pub dynamic: bool,
}

#[napi(object)]
pub struct LexOperator {
    pub text: Utf16String,
    pub start: u32,
    pub end: u32,
}

// use_nullable: a `None` separator must be the JS value `null`, not a missing property.
#[napi(object, use_nullable = true)]
pub struct LexSegment {
    pub text: Utf16String,
    pub start: u32,
    pub end: u32,
    pub words: Vec<LexWord>,
    pub operators: Vec<LexOperator>,
    pub separator: Option<Utf16String>,
}

#[napi(object)]
pub struct ShellLexResult {
    pub dialect: Utf16String,
    pub segments: Vec<LexSegment>,
    pub certain: bool,
    pub uncertainties: Vec<Utf16String>,
}

#[napi(js_name = "splitShellSegmentsConservative")]
pub fn split_shell_segments_conservative(command: Utf16String) -> Vec<Utf16String> {
    strings(core::split_shell_segments_conservative(&command))
}

#[napi(js_name = "tokenizeShellSegmentConservative")]
pub fn tokenize_shell_segment_conservative(segment: Utf16String) -> Vec<Utf16String> {
    strings(core::tokenize_shell_segment_conservative(&segment))
}

#[napi(js_name = "dialectOfTool")]
pub fn dialect_of_tool(tool: Utf16String) -> Utf16String {
    utf16(core::dialect_of_tool(&tool).as_str())
}

#[napi(js_name = "lexShell")]
pub fn lex_shell(command: Utf16String, dialect: Utf16String) -> ShellLexResult {
    let result = core::lex_shell(&command, &dialect);
    ShellLexResult {
        dialect: Utf16String::from(result.dialect),
        segments: result
            .segments
            .into_iter()
            .map(|segment| LexSegment {
                text: Utf16String::from(segment.text),
                start: index(segment.start),
                end: index(segment.end),
                words: segment
                    .words
                    .into_iter()
                    .map(|word| LexWord {
                        value: Utf16String::from(word.value),
                        start: index(word.start),
                        end: index(word.end),
                        quoted: word.quoted,
                        empty: word.empty,
                        dynamic: word.dynamic,
                    })
                    .collect(),
                operators: segment
                    .operators
                    .into_iter()
                    .map(|operator| LexOperator {
                        text: Utf16String::from(operator.text),
                        start: index(operator.start),
                        end: index(operator.end),
                    })
                    .collect(),
                separator: segment.separator.map(|separator| utf16(separator.as_str())),
            })
            .collect(),
        certain: result.certain,
        uncertainties: result
            .uncertainties
            .into_iter()
            .map(|code| utf16(code.as_str()))
            .collect(),
    }
}
