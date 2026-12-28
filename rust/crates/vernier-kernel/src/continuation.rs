//! Text continuation boundaries are measured in JS UTF-16 units, except for the
//! anchor and context, which take suffixes by Unicode code point.
const MAX_CHARS: usize = 4 * 1024 * 1024;

fn suffix(text: &[u16], count: usize) -> usize {
    let mut start = text.len();
    for _ in 0..count {
        if start == 0 {
            break;
        }
        start -= 1;
        if (0xdc00..=0xdfff).contains(&text[start])
            && start > 0
            && (0xd800..=0xdbff).contains(&text[start - 1])
        {
            start -= 1;
        }
    }
    start
}
pub fn offsets(body: &[u16]) -> (usize, usize) {
    (suffix(body, 2048), suffix(body, 64))
}

fn space(ch: u16) -> bool {
    matches!(ch,0x09..=0x0d | 0x20 | 0xa0 | 0x1680 | 0x2000..=0x200a | 0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000 | 0xfeff)
}

// Check the first occurrence in linear time, including overlapping matches.
fn first(h: &[u16], needle: &[u16]) -> Option<usize> {
    if needle.is_empty() {
        return Some(0);
    }
    let mut jumps = vec![0; needle.len()];
    let mut j = 0;
    for i in 1..needle.len() {
        while j > 0 && needle[i] != needle[j] {
            j = jumps[j - 1];
        }
        if needle[i] == needle[j] {
            j += 1;
        }
        jumps[i] = j;
    }
    j = 0;
    for (i, &v) in h.iter().enumerate() {
        while j > 0 && v != needle[j] {
            j = jumps[j - 1];
        }
        if v == needle[j] {
            j += 1;
        }
        if j == needle.len() {
            return Some(i + 1 - j);
        }
    }
    None
}

/// The caller slices the original chunk at this offset. No normalization, implicit
/// whitespace trimming, or reconstruction of invalid provider output is allowed.
pub fn splice(body: &[u16], chunk: &[u16], child: bool) -> Option<usize> {
    if char::decode_utf16(chunk.iter().copied()).any(|v| v.is_err()) {
        return None;
    }
    let at = suffix(body, 64);
    let anchor = &body[at..];
    let overlap = if chunk.starts_with(anchor) {
        anchor
    } else {
        if at == 0 {
            return None;
        }
        let start = body[..at]
            .iter()
            .rposition(|&v| v == 10)
            .map_or(0, |i| i + 1);
        if start >= at || at - start > 256 {
            return None;
        }
        let line = &body[start..];
        if !chunk.starts_with(line) || first(body, line) != Some(start) {
            return None;
        }
        line
    };
    let more = &chunk[overlap.len()..];
    if (overlap != anchor && more.starts_with(overlap))
        || more.iter().copied().all(space)
        || (!child && body.len() + more.len() > MAX_CHARS)
        || (anchor.len() >= 16 && more.starts_with(anchor))
        || (!anchor.is_empty() && more.len() >= 64 && body.ends_with(more))
    {
        return None;
    }
    Some(overlap.len())
}
pub fn arm(tokens: f64, window: f64, previous: Option<(f64, f64)>) -> bool {
    if !(window > 0. && tokens >= 0.) || tokens / window < 0.5 {
        return false;
    }
    !previous.is_some_and(|(last, size)| size == window && tokens - last < 0.25 * window)
}
#[cfg(test)]
mod tests {
    use super::*;
    fn units(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }
    #[test]
    fn preserve_points_and_ecmascript_whitespace() {
        let body = units(&format!("x{}", "😀".repeat(64)));
        assert_eq!(offsets(&body), (0, 1));
        let mut chunk = body[1..].to_vec();
        chunk.push(0xfeff);
        assert_eq!(splice(&body, &chunk, false), None);
        chunk.push(0x85);
        assert_eq!(splice(&body, &chunk, false), Some(128));
        chunk.push(0xd800);
        assert_eq!(splice(&body, &chunk, true), None);
        assert_eq!(splice(&[], &units("正文"), false), Some(0));
    }
    #[test]
    fn restart_line_must_be_unique() {
        let line = format!("return {}", "b".repeat(61));
        let chunk = units(&(line.clone() + ";"));
        assert_eq!(
            splice(&units(&format!("a\r\n{line}")), &chunk, false),
            Some(line.len())
        );
        assert_eq!(
            splice(&units(&format!("{line}\n{line}")), &chunk, false),
            None
        );
        assert_eq!(first(&units("aaaaab"), &units("aaab")), Some(2));
    }
    #[test]
    fn rearm_is_relative_to_the_same_window() {
        assert!(arm(50., 100., None));
        assert!(!arm(74., 100., Some((50., 100.))));
        assert!(arm(75., 100., Some((50., 100.))));
        assert!(arm(51., 100., Some((50., 90.))));
        assert!(!arm(f64::NAN, 100., None));
        assert!(!arm(1., 0., None));
    }
}
