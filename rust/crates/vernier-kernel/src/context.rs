//! Count encoded bytes as TextEncoder would, including isolated surrogate replacement.
pub fn bytes(units: &[u16]) -> usize {
    char::decode_utf16(units.iter().copied())
        .map(|unit| unit.unwrap_or(char::REPLACEMENT_CHARACTER).len_utf8())
        .sum()
}

pub fn keep<'a>(header: &[u16], turns: impl IntoIterator<Item = &'a [u16]>, limit: usize) -> usize {
    let mut used = bytes(header);
    let mut retained = 0;
    for turn in turns {
        let next = used
            .saturating_add(usize::from(retained > 0))
            .saturating_add(bytes(turn));
        if next > limit {
            break;
        }
        used = next;
        retained += 1;
    }
    retained
}

pub fn estimate(text: &[u16]) -> f64 {
    let wide = text
        .iter()
        .filter(
            |&&unit| matches!(unit,0x2e80..=0x9fff|0xac00..=0xd7af|0xf900..=0xfaff|0xff00..=0xffef),
        )
        .count();
    ((text.len() - wide) as f64 / 4.0 + wide as f64 / 1.5).ceil()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn prefix_does_not_skip_an_oversized_turn() {
        let prefix = [0x4e2d, 10];
        let rows = [&[0xd83d, 0xde00][..], &[0xdfff], &[10]];
        assert_eq!(bytes(&prefix), 4);
        assert_eq!(keep(&prefix, rows, 3), 0);
        assert_eq!(keep(&prefix, rows, 8), 1);
        assert_eq!(keep(&prefix, rows, 11), 1);
        assert_eq!(keep(&prefix, rows, 12), 2);
        assert_eq!(keep(&prefix, rows, 14), 3);
    }
    #[test]
    fn token_estimate_uses_js_code_units() {
        assert_eq!(estimate(&[]), 0.);
        assert_eq!(estimate(&[0x4e2d, 0xac00, 0xd83d, 0xde00, 0xffff]), 3.);
        assert_eq!(estimate(&[0x2e7f, 0xd7b0, 0xfff0, 0xfaff]), 2.);
    }
}
