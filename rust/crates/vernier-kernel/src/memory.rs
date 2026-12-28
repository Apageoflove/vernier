//! The FTS side index persists these four integers. Changing the sign, the RNG
//! advance order or the tie rule would make existing rows unreachable.
pub fn buckets(v: &[f32]) -> [u32; 4] {
    let mut out = [0; 4];
    let mut dominant = 0;
    for i in 1..v.len() {
        if v[i].abs() > v[dominant].abs() {
            dominant = i
        }
    }
    if !v.is_empty() {
        out[0] = 2 * dominant as u32 + u32::from(v[dominant] < 0.);
    }
    let mut seed = 0x9e3779b9u32;
    for band in &mut out[1..] {
        for _ in 0..6 {
            let mut sum = 0.;
            for &x in v {
                seed ^= seed << 13;
                seed ^= seed >> 17;
                seed ^= seed << 5;
                let n = f64::from(x);
                sum += if (seed as i32) < 0 { n } else { -n };
            }
            *band = 2 * *band + u32::from(sum > 0.);
        }
    }
    out
}
pub fn similarity<'a>(query: &[f32], rows: impl IntoIterator<Item = &'a [f32]>) -> f64 {
    let mut best = f64::NEG_INFINITY;
    for row in rows {
        if row.len() > query.len() {
            return f64::NAN;
        }
        let mut dot = 0.;
        for (&v, &q) in row.iter().zip(query) {
            dot += f64::from(v) * f64::from(q);
        }
        if dot.is_nan() {
            return dot;
        }
        best = best.max(dot);
    }
    best
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ties_preserve_first_and_empty() {
        assert_eq!(buckets(&[]), [0; 4]);
        assert_eq!(buckets(&[-1., 1., -1.])[0], 1);
        assert_eq!(buckets(&[-0., 0.])[0], 0);
        assert_eq!(buckets(&[0., 1., -1.])[0], 2);
    }
    #[test]
    fn js_number_multiply_and_accumulate() {
        assert_eq!(similarity(&[1., 2.], [&[-1., 0.][..], &[1., 2.]]), 5.);
        assert_eq!(similarity(&[0.], []), f64::NEG_INFINITY);
        assert!(similarity(&[0.], [&[1., 1.][..]]).is_nan());
        assert!(similarity(&[0.], [&[f32::NAN][..]]).is_nan());
    }
}
