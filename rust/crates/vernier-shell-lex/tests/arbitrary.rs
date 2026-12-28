//! Robustness: arbitrary UTF-16 code unit sequences (lone surrogates included) must never panic,
//! never hang, and must always yield spans that point back into the input.

use vernier_shell_lex::{
    ShellDialect, dialect_of_tool, lex_shell, split_shell_segments_conservative,
    tokenize_shell_segment_conservative,
};

const CASES: usize = 200_000;
const SEED: u64 = 0x5EED_1217_C0DE_0001;

/// xorshift64*: tiny, deterministic, good enough to drive a fixed-seed robustness sweep.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }

    fn below(&mut self, bound: u64) -> u64 {
        (self.next() >> 11) % bound
    }
}

/// Code units the scanner branches on, plus every `\s` flavour and both surrogate halves.
const HOT: &[u16] = &[
    0x22, 0x27, 0x60, 0x5C, 0x24, 0x28, 0x29, 0x7B, 0x7D, 0x3C, 0x3E, 0x26, 0x7C, 0x3B, 0x23, 0x40,
    0x0A, 0x0D, 0x20, 0x09, 0x0B, 0x0C, 0xA0, 0x1680, 0x2000, 0x200A, 0x2028, 0x2029, 0x202F,
    0x205F, 0x3000, 0xFEFF, 0x2018, 0x2019, 0x201C, 0x201D, 0x30, 0x31, 0x39, 0x61, 0x6E, 0x74,
    0x5F, 0x3A, 0xD800, 0xDBFF, 0xDC00, 0xDFFF, 0xD83D, 0xDE00, 0x00, 0xFFFF,
];

fn random_units(rng: &mut Rng) -> Vec<u16> {
    let len = match rng.below(10) {
        0 => rng.below(4),
        1..=7 => rng.below(33),
        _ => rng.below(97),
    } as usize;
    // Three flavours: fully arbitrary units, hot units only, and a mix.
    let flavour = rng.below(3);
    (0..len)
        .map(|_| {
            let arbitrary = match flavour {
                0 => true,
                1 => false,
                _ => rng.below(4) == 0,
            };
            if arbitrary {
                rng.next() as u16
            } else {
                HOT[rng.below(HOT.len() as u64) as usize]
            }
        })
        .collect()
}

fn check_lex(input: &[u16], dialect: &str) {
    let dialect_units: Vec<u16> = dialect.encode_utf16().collect();
    let result = lex_shell(input, &dialect_units);
    assert_eq!(result.dialect, dialect_units, "dialect must be echoed");
    assert_eq!(result.certain, result.uncertainties.is_empty());
    for (n, code) in result.uncertainties.iter().enumerate() {
        assert!(
            !result.uncertainties[..n].contains(code),
            "duplicate uncertainty {code:?}"
        );
    }
    let mut previous_end = 0;
    for segment in &result.segments {
        assert!(
            segment.start <= segment.end && segment.end <= input.len(),
            "segment span {input:?}"
        );
        assert!(
            segment.start >= previous_end,
            "segments overlap or go backwards {input:?}"
        );
        previous_end = segment.end;
        assert_eq!(
            segment.text,
            input[segment.start..segment.end],
            "segment text {input:?}"
        );
        let mut word_end = segment.start;
        for word in &segment.words {
            assert!(
                word.start < word.end,
                "word span must be non-empty {input:?}"
            );
            assert!(
                word.start >= word_end && word.end <= segment.end,
                "word span {input:?}"
            );
            word_end = word.end;
            assert_eq!(word.empty, word.value.is_empty());
        }
        for op in &segment.operators {
            assert!(
                op.start < op.end,
                "operator span must be non-empty {input:?}"
            );
            assert!(
                op.start >= segment.start && op.end <= segment.end,
                "operator span {input:?}"
            );
            assert_eq!(op.text, input[op.start..op.end], "operator text {input:?}");
        }
    }
}

#[test]
fn arbitrary_code_units_never_panic_and_spans_stay_in_bounds() {
    let mut rng = Rng(SEED);
    let mut with_lone_surrogate = 0usize;
    for _ in 0..CASES {
        let input = random_units(&mut rng);
        if String::from_utf16(&input).is_err() {
            with_lone_surrogate += 1;
        }

        check_lex(&input, "bash");
        check_lex(&input, "powershell");

        let segments = split_shell_segments_conservative(&input);
        assert!(
            segments.iter().all(|segment| !segment.is_empty()),
            "empty split segment {input:?}"
        );
        assert!(segments.iter().map(Vec::len).sum::<usize>() <= input.len());

        let tokens = tokenize_shell_segment_conservative(&input);
        assert!(
            tokens.iter().all(|token| !token.is_empty()),
            "empty token {input:?}"
        );
        assert!(tokens.iter().map(Vec::len).sum::<usize>() <= input.len());

        let is_powershell = input == "powershell".encode_utf16().collect::<Vec<u16>>();
        let expected = if is_powershell {
            ShellDialect::PowerShell
        } else {
            ShellDialect::Bash
        };
        assert_eq!(dialect_of_tool(&input), expected);
    }
    // The sweep is only meaningful if ill-formed input is actually exercised.
    assert!(
        with_lone_surrogate > CASES / 4,
        "too few ill-formed inputs: {with_lone_surrogate}"
    );
    println!(
        "arbitrary: {CASES} sequences, {with_lone_surrogate} with lone surrogates, seed {SEED:#x}"
    );
}
