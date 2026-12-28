//! Revision 1 projection keys must be identical for existing SQLite catalogs.
pub struct Plan {
    width: usize,
    weights: Vec<f32>,
}

impl Plan {
    pub fn new(width: usize) -> Option<Self> {
        if !(1..=65536).contains(&width) {
            return None;
        }
        let mut state = 0x74d2_ec59u32;
        let weights = (0..width * 60)
            .map(|_| {
                state ^= state << 13;
                state ^= state >> 17;
                state ^= state << 5;
                (state as i32) as f32 / 2147483648.0
            })
            .collect();
        Some(Self { width, weights })
    }

    pub fn project(&self, values: &[f32]) -> Option<[u32; 18]> {
        if values.len() != self.width {
            return None;
        }
        let norm = values
            .iter()
            .fold(0.0, |sum, &value| sum + f64::from(value) * f64::from(value));
        if !norm.is_finite() || norm < 1e-12 {
            return None;
        }
        let mut result = [0; 18];
        let mut planes = self.weights.chunks_exact(self.width);
        for signatures in result.chunks_exact_mut(3) {
            let mut key = 0;
            let mut first = (f64::INFINITY, 0);
            let mut second = first;
            for bit in 0..10 {
                let dot = values
                    .iter()
                    .zip(planes.next()?)
                    .fold(0.0, |sum, (&value, &weight)| {
                        sum + f64::from(value) * f64::from(weight)
                    });
                if dot >= 0.0 {
                    key |= 1 << bit;
                }
                let candidate = (dot.abs(), bit);
                if candidate < first {
                    second = first;
                    first = candidate;
                } else if candidate < second {
                    second = candidate;
                }
            }
            signatures.copy_from_slice(&[key, key ^ (1 << first.1), key ^ (1 << second.1)]);
        }
        Some(result)
    }
}

pub fn similarities(bytes: &[u8], views: &[&[f32]], output: &mut [f64]) -> bool {
    if views.len() != output.len()
        || views.is_empty()
        || views
            .iter()
            .any(|view| view.len().checked_mul(4) != Some(bytes.len()))
    {
        return false;
    }
    for (view, score) in views.iter().zip(output.iter_mut()) {
        *score = bytes
            .chunks_exact(4)
            .zip(*view)
            .fold(0.0, |sum, (chunk, &weight)| {
                let value = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
                sum + f64::from(weight) * f64::from(value)
            });
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn invalid_vectors_and_single_bit_probes() {
        let plan = Plan::new(3).unwrap();
        assert!(Plan::new(0).is_none());
        for row in [
            &[1., 0.][..],
            &[0., 0., 0.],
            &[1., f32::INFINITY, 1.],
            &[f32::NAN, 1., 2.],
        ] {
            assert!(plan.project(row).is_none());
        }
        for keys in plan.project(&[0.0, 1.0, 0.0]).unwrap().chunks_exact(3) {
            assert_eq!((keys[0] ^ keys[1]).count_ones(), 1);
            assert_eq!((keys[0] ^ keys[2]).count_ones(), 1);
            assert_ne!(keys[1], keys[2]);
        }
    }
    #[test]
    fn comparison_is_little_endian_and_exact() {
        let bytes: Vec<_> = [1.0f32, 2.0]
            .into_iter()
            .flat_map(f32::to_le_bytes)
            .collect();
        let mut output = [0.0; 2];
        let views = [&[1., 2.][..], &[-1., 0.5][..]];
        assert!(similarities(&bytes, &views, &mut output));
        assert_eq!(output, [5., 0.]);
        assert!(!similarities(&bytes[1..], &views, &mut output));
    }
}
