//! Compares the Rust port against golden data produced by the TypeScript implementation
//! (`rust/tools/gen-shell-lex-golden.mjs`). Every field of every case must match exactly.

use serde_json::{Map, Value, json};
use vernier_shell_lex::{
    ShellLexResult, dialect_of_tool, lex_shell, split_shell_segments_conservative,
    tokenize_shell_segment_conservative,
};

const GOLDEN: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/golden/shell-lex.jsonl");

/// Golden string encoding: a JSON string when well-formed, `{"u16": [...]}` otherwise.
fn decode(value: &Value) -> Vec<u16> {
    match value {
        Value::String(s) => s.encode_utf16().collect(),
        Value::Object(map) => map["u16"]
            .as_array()
            .expect("u16 array")
            .iter()
            .map(|unit| u16::try_from(unit.as_u64().expect("code unit")).expect("u16 range"))
            .collect(),
        other => panic!("unexpected string encoding: {other}"),
    }
}

fn encode(units: &[u16]) -> Value {
    match String::from_utf16(units) {
        Ok(s) => Value::String(s),
        Err(_) => json!({ "u16": units }),
    }
}

fn encode_list(items: &[Vec<u16>]) -> Value {
    Value::Array(items.iter().map(|item| encode(item)).collect())
}

fn encode_result(result: &ShellLexResult) -> Value {
    let segments: Vec<Value> = result
        .segments
        .iter()
        .map(|segment| {
            let words: Vec<Value> = segment
                .words
                .iter()
                .map(|word| {
                    json!({
                        "value": encode(&word.value),
                        "start": word.start,
                        "end": word.end,
                        "quoted": word.quoted,
                        "empty": word.empty,
                        "dynamic": word.dynamic,
                    })
                })
                .collect();
            let operators: Vec<Value> = segment
                .operators
                .iter()
                .map(|op| json!({ "text": encode(&op.text), "start": op.start, "end": op.end }))
                .collect();
            json!({
                "text": encode(&segment.text),
                "start": segment.start,
                "end": segment.end,
                "words": words,
                "operators": operators,
                "separator": segment.separator.map(|separator| separator.as_str()),
            })
        })
        .collect();
    let uncertainties: Vec<&str> = result
        .uncertainties
        .iter()
        .map(|code| code.as_str())
        .collect();
    json!({
        "dialect": encode(&result.dialect),
        "segments": segments,
        "certain": result.certain,
        "uncertainties": uncertainties,
    })
}

fn field<'a>(case: &'a Map<String, Value>, name: &str) -> &'a Value {
    case.get(name)
        .unwrap_or_else(|| panic!("golden case is missing `{name}`"))
}

#[test]
fn rust_port_matches_typescript_golden_data() {
    let raw = std::fs::read_to_string(GOLDEN).expect("golden file is readable");
    let mut lines = raw.lines().filter(|line| !line.trim().is_empty());

    let header: Value =
        serde_json::from_str(lines.next().expect("header line")).expect("header json");
    assert_eq!(header["format"], "vernier-shell-lex-golden");
    assert_eq!(header["version"], 1);
    let fixed = header["fixed"].as_u64().expect("fixed count");
    let echo = header["dialectEcho"].as_u64().expect("dialectEcho count");
    let random = header["random"].as_u64().expect("random count");
    assert!(
        fixed >= 300,
        "fixed corpus must hold at least 300 cases, found {fixed}"
    );
    assert!(
        random >= 2000,
        "random corpus must hold at least 2000 cases, found {random}"
    );

    let mut cases = 0u64;
    let mut comparisons = 0u64;
    let mut failures: Vec<String> = Vec::new();
    for line in lines {
        let parsed: Value = serde_json::from_str(line).expect("case json");
        let case = parsed.as_object().expect("case object");
        let id = field(case, "id").as_str().expect("id");
        let input = decode(field(case, "input"));
        cases += 1;

        let mut check = |what: &str, actual: Value, expected: &Value| {
            comparisons += 1;
            if actual != *expected && failures.len() < 10 {
                failures.push(format!(
                    "{id} {what}\n  input units: {input:?}\n  expected: {expected}\n  actual:   {actual}"
                ));
            }
        };

        check(
            "split",
            encode_list(&split_shell_segments_conservative(&input)),
            field(case, "split"),
        );
        check(
            "tokenize",
            encode_list(&tokenize_shell_segment_conservative(&input)),
            field(case, "tokenize"),
        );
        check(
            "dialectOfTool",
            Value::from(dialect_of_tool(&input).as_str()),
            field(case, "dialectOfTool"),
        );
        let runs = field(case, "lex").as_array().expect("lex array");
        assert!(!runs.is_empty(), "{id}: no lex runs");
        for run in runs {
            let dialect = decode(&run["dialect"]);
            let label = format!("lexShell[{}]", String::from_utf16_lossy(&dialect));
            check(
                &label,
                encode_result(&lex_shell(&input, &dialect)),
                &run["result"],
            );
        }
    }

    assert_eq!(
        cases,
        fixed + echo + random,
        "case count differs from the header"
    );
    assert!(
        failures.is_empty(),
        "{} golden mismatch(es) (showing up to 10):\n{}",
        failures.len(),
        failures.join("\n")
    );
    println!("golden: {cases} cases, {comparisons} comparisons, 0 mismatches");
}
