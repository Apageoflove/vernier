pub struct View {
    pub topic: Vec<f32>,
    pub corrected: Vec<f32>,
}

pub struct Alignment {
    pub center: Vec<f32>,
    pub direction: Vec<f32>,
    pub queries: Vec<View>,
    pub background: Option<Vec<f32>>,
    pub subject: Option<Vec<f32>>,
}

#[derive(Debug, PartialEq)]
pub struct Scores {
    pub topics: Vec<f64>,
    pub corrected: Vec<f64>,
    pub background: Option<f64>,
    pub subject: Option<f64>,
}

fn dot(left: &[f32], right: &[f32]) -> f64 {
    left.iter()
        .zip(right)
        .map(|(&value, &weight)| f64::from(value) * f64::from(weight))
        .sum()
}

fn normalize(row: &mut [f32]) -> Option<()> {
    let squared = dot(row, row);
    if !squared.is_finite() || squared < 1e-12 {
        return None;
    }
    let length = squared.sqrt();
    for value in row {
        *value = (f64::from(*value) / length) as f32;
    }
    Some(())
}

fn remove_direction(row: &mut [f32], direction: &[f32]) {
    let offset = dot(row, direction);
    for (value, &weight) in row.iter_mut().zip(direction) {
        *value = (f64::from(*value) - offset * f64::from(weight)) as f32;
    }
}

impl Alignment {
    pub fn score(&self, bytes: &[u8]) -> Option<Scores> {
        let dimensions = self.direction.len();
        if dimensions.checked_mul(4)? != bytes.len()
            || self.center.len() != dimensions
            || self.queries.is_empty()
            || self
                .queries
                .iter()
                .any(|view| view.topic.len() != dimensions || view.corrected.len() != dimensions)
            || [&self.background, &self.subject]
                .into_iter()
                .flatten()
                .any(|row| row.len() != dimensions)
        {
            return None;
        }
        let mut corrected: Vec<_> = bytes
            .chunks_exact(4)
            .map(|chunk| f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]))
            .collect();
        normalize(&mut corrected)?;
        let mut topic: Vec<_> = corrected
            .iter()
            .zip(&self.center)
            .map(|(value, center)| value - center)
            .collect();
        remove_direction(&mut corrected, &self.direction);
        remove_direction(&mut topic, &self.direction);
        normalize(&mut corrected)?;
        normalize(&mut topic)?;
        Some(Scores {
            topics: self
                .queries
                .iter()
                .map(|view| dot(&view.topic, &topic))
                .collect(),
            corrected: self
                .queries
                .iter()
                .map(|view| dot(&view.corrected, &corrected))
                .collect(),
            background: self.background.as_ref().map(|row| dot(row, &topic)),
            subject: self.subject.as_ref().map(|row| dot(row, &topic)),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn projected_scores_preserve_distinct_views_and_reject_bad_passages() {
        let basis = Alignment {
            center: vec![0.6, 0.0, 0.0],
            direction: vec![0.0, 0.0, 1.0],
            queries: vec![View {
                topic: vec![0.0, 1.0, 0.0],
                corrected: vec![1.0, 0.0, 0.0],
            }],
            subject: None,
            background: Some(vec![1.0, 0.0, 0.0]),
        };
        let bytes = |values: [f32; 3]| {
            values
                .into_iter()
                .flat_map(f32::to_le_bytes)
                .collect::<Vec<_>>()
        };
        let score = basis.score(&bytes([3.0, 4.0, 0.0])).unwrap();
        assert_eq!(score.topics, [1.0]);
        assert_eq!(score.corrected, [f64::from(0.6_f32)]);
        assert_eq!(score.background, Some(0.0));
        assert_eq!(score.subject, None);
        assert!(basis.score(&[0; 11]).is_none());
        for values in [[0.0; 3], [0.0, 0.0, 1.0], [f32::NAN; 3], [f32::INFINITY; 3]] {
            assert!(basis.score(&bytes(values)).is_none());
        }
    }
}
