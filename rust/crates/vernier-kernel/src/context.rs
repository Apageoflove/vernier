//! Count encoded bytes as TextEncoder would, including isolated surrogate replacement.
pub fn bytes(units: &[u16]) -> usize {
    // Each surrogate independently costs three replacement bytes. A paired
    // high/low instead encodes as four bytes, saving two. Adjacent pairs
    // cannot overlap, so the two counts can be vectorized independently.
    let bytes = units
        .iter()
        .map(|&u| usize::from(u >= 0x80) + usize::from(u >= 0x800))
        .sum::<usize>();
    let pairs = units
        .windows(2)
        .map(|p| usize::from((p[0] & 0xfc00 == 0xd800) & (p[1] & 0xfc00 == 0xdc00)))
        .sum::<usize>();
    units.len() + bytes - 2 * pairs
}

pub fn keep<'a>(header: &[u16], turns: impl IntoIterator<Item = &'a [u16]>, limit: usize) -> usize {
    let sizes = turns
        .into_iter()
        .map(|turn| Ok::<_, std::convert::Infallible>(bytes(turn)));
    keep_sizes(header, sizes, limit).unwrap_or_else(|never| match never {})
}

/// Stop reading the host array at the first rejected line. A very long session
/// can have thousands of discarded turns, whose text never needs to cross N-API.
pub fn keep_sizes<E>(
    header: &[u16],
    sizes: impl Iterator<Item = Result<usize, E>>,
    limit: usize,
) -> Result<usize, E> {
    let mut used = bytes(header);
    let mut retained = 0;
    for size in sizes {
        let next = used
            .saturating_add(usize::from(retained > 0))
            .saturating_add(size?);
        if next > limit {
            break;
        }
        used = next;
        retained += 1;
    }
    Ok(retained)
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
    fn utf8_bytes_agree_on_all_units_and_surrogate_boundaries() {
        for unit in 0..=u16::MAX {
            for input in [
                [0xd800, unit, 0xdc00],
                [0xdc00, unit, 0xd800],
                [0, unit, 0xffff],
            ] {
                let expected = char::decode_utf16(input)
                    .map(|c| c.unwrap_or(char::REPLACEMENT_CHARACTER).len_utf8())
                    .sum::<usize>();
                assert_eq!(bytes(&input), expected);
            }
        }
        assert_eq!(bytes(&[]), 0);
    }

    #[test]
    fn never_fetch_the_discarded_tail() {
        let mut sizes = [Ok(2), Ok(1), Err("unreachable")].into_iter();
        assert_eq!(keep_sizes(&[65], &mut sizes, 4), Ok(1));
        assert_eq!(sizes.next(), Some(Err("unreachable")));
        assert_eq!(
            keep_sizes(&[], [Err("conversion")].into_iter(), 100),
            Err("conversion")
        );
    }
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
