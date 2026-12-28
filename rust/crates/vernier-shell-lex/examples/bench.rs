//! Times the Rust core on the exact input batch dumped by `rust/tools/diff-shell-lex.mjs --dump`.
//! Record only: the numbers go to rust/NOTES.txt and are not a pass/fail criterion.
//!
//! `cargo run --release -p vernier-shell-lex --example bench -- <dump-file>`

use std::hint::black_box;
use std::time::Instant;
use vernier_shell_lex::{
    dialect_of_tool, lex_shell, split_shell_segments_conservative,
    tokenize_shell_segment_conservative,
};

fn read_u32(bytes: &[u8], offset: &mut usize) -> usize {
    let chunk: [u8; 4] = bytes[*offset..*offset + 4].try_into().expect("u32");
    *offset += 4;
    u32::from_le_bytes(chunk) as usize
}

fn main() {
    let path = std::env::args().nth(1).expect("usage: bench <dump-file>");
    let bytes = std::fs::read(&path).expect("dump file is readable");
    let mut offset = 0;
    let count = read_u32(&bytes, &mut offset);
    let mut inputs: Vec<Vec<u16>> = Vec::with_capacity(count);
    for _ in 0..count {
        let len = read_u32(&bytes, &mut offset);
        let units = bytes[offset..offset + len * 2]
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        offset += len * 2;
        inputs.push(units);
    }
    assert_eq!(offset, bytes.len(), "trailing bytes in dump file");

    let bash: Vec<u16> = "bash".encode_utf16().collect();
    let powershell: Vec<u16> = "powershell".encode_utf16().collect();
    let mut samples = Vec::new();
    for _ in 0..3 {
        let started = Instant::now();
        for input in &inputs {
            black_box(split_shell_segments_conservative(black_box(input)));
            black_box(tokenize_shell_segment_conservative(black_box(input)));
            black_box(dialect_of_tool(black_box(input)));
            black_box(lex_shell(black_box(input), &bash));
            black_box(lex_shell(black_box(input), &powershell));
        }
        samples.push(format!("{:.1}", started.elapsed().as_secs_f64() * 1000.0));
    }
    println!(
        "bench rust-core: {} ms (3 rounds, {count} inputs x 5 calls)",
        samples.join(" / ")
    );
}
