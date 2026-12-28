use std::cmp::Ordering;

#[derive(Clone, Default)]
pub struct Candidate {
    pub tier: i32,
    pub metered: bool,
    pub family: Vec<u16>,
    pub utility: f64,
    pub merit: f64,
    pub band: f64,
    pub price: Option<f64>,
    pub samples: u32,
    pub successes: u32,
    pub last_failure: bool,
    pub general: Option<f64>,
    pub metrics: Vec<Option<f64>>,
}

pub struct Selection {
    pub primary: usize,
    pub alternate: Option<usize>,
    pub first: Vec<usize>,
    pub omitted: usize,
}

impl Candidate {
    fn dominates(&self, other: &Self) -> bool {
        let win_rate = |row: &Self| f64::from(row.successes) / f64::from(row.samples.max(1));
        if self.samples >= 4
            && other.samples >= 4
            && win_rate(self) >= 0.8
            && win_rate(other) <= 0.25
        {
            return true;
        }
        if self.last_failure
            || self.samples >= 3 && win_rate(self) < 0.6
            || other.samples >= 3 && win_rate(other) >= 0.8
        {
            return false;
        }
        let general = self
            .general
            .zip(other.general)
            .map(|(left, right)| left - right);
        if general.is_some_and(|gap| gap < 0.0) {
            return false;
        }
        let mut count = 0;
        let mut total = 0.0;
        let mut strong = true;
        for (left, right) in self.metrics.iter().zip(&other.metrics) {
            if let (Some(left), Some(right)) = (left, right) {
                let gap = left - right;
                if gap < 0.0 {
                    return false;
                }
                count += 1;
                total += gap;
                strong &= gap >= 8.0;
            }
        }
        count > 0
            && total / f64::from(count) >= 6.0
            && (general.is_some_and(|gap| gap >= 8.0) || count >= 2 && strong)
    }
}

pub fn select(pool: &[Candidate], quality_first: bool, specialist: bool) -> Option<Selection> {
    if pool
        .iter()
        .any(|row| !row.utility.is_finite() || !row.merit.is_finite() || !row.band.is_finite())
    {
        return None;
    }
    let payable = pool.iter().all(|row| row.metered);
    let mut leaders: Vec<_> = (0..pool.len())
        .filter(|&index| payable || !pool[index].metered)
        .collect();
    let mut supported = vec![false; pool.len()];
    let mut beaten = vec![false; pool.len()];
    let eligible = leaders.len();
    if quality_first {
        for &left in &leaders {
            for &right in &leaders {
                if left != right && pool[left].dominates(&pool[right]) {
                    supported[left] = true;
                    beaten[right] = true;
                }
            }
        }
        if leaders.iter().any(|&index| !beaten[index]) {
            leaders.retain(|&index| !beaten[index]);
        }
    }
    let support = |index: usize| supported[index] && !beaten[index];
    let compare = |&left: &usize, &right: &usize| {
        let (first, second) = (&pool[left], &pool[right]);
        first
            .tier
            .cmp(&second.tier)
            .then_with(|| support(right).cmp(&support(left)))
            .then_with(|| {
                second
                    .band
                    .partial_cmp(&first.band)
                    .unwrap_or(Ordering::Equal)
            })
            .then_with(|| {
                second
                    .utility
                    .partial_cmp(&first.utility)
                    .unwrap_or(Ordering::Equal)
            })
    };
    leaders.sort_by(compare);
    let tier = pool[*leaders.first()?].tier;
    let first: Vec<_> = leaders
        .iter()
        .copied()
        .take_while(|&index| pool[index].tier == tier)
        .collect();
    let primary = first.iter().copied().find(|&index| {
        !specialist
            || !first.iter().any(|&peer| {
                let (row, challenger) = (&pool[index], &pool[peer]);
                let Some((price, competitor)) = row.price.zip(challenger.price) else {
                    return false;
                };
                support(peer) >= support(index)
                    && competitor <= price
                    && challenger.merit >= row.merit
                    && (competitor < price || challenger.merit > row.merit)
            })
    })?;
    let different = |&index: &usize| {
        !pool[index].family.is_empty()
            && !pool[primary].family.is_empty()
            && pool[index].family != pool[primary].family
    };
    let alternate = leaders
        .iter()
        .copied()
        .find(different)
        .or_else(|| (0..pool.len()).filter(different).min_by(compare));
    Some(Selection {
        primary,
        alternate,
        first,
        omitted: eligible - leaders.len(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn metered_routes_can_only_be_primary_in_a_metered_pool() {
        let paid = Candidate {
            metered: true,
            tier: 2,
            family: vec![1],
            utility: 30.0,
            ..Default::default()
        };
        let free = Candidate {
            tier: 1,
            family: vec![2],
            ..Default::default()
        };
        let pool = [paid, free];
        let choice = select(&pool, true, true).unwrap();
        assert_eq!((choice.primary, choice.alternate), (1, Some(0)));
        assert_eq!(select(&pool[..1], true, false).unwrap().primary, 0);
        assert!(select(&[], false, false).is_none());
    }

    #[test]
    fn missing_metrics_are_not_zero_and_recent_failures_veto_benchmarks() {
        let mut best = Candidate {
            metrics: vec![Some(88.0), Some(90.0)],
            ..Default::default()
        };
        let mut other = Candidate {
            metrics: vec![Some(80.0), None],
            ..Default::default()
        };
        assert!(!best.dominates(&other));
        other.metrics[1] = Some(78.0);
        assert!(best.dominates(&other));
        best.last_failure = true;
        assert!(!best.dominates(&other));
        best.samples = 5;
        best.successes = 4;
        other.samples = 4;
        other.successes = 1;
        assert!(best.dominates(&other));
    }

    #[test]
    fn evidence_filters_before_specialists_apply_the_price_frontier() {
        let pool = [
            Candidate {
                general: Some(35.0),
                metrics: vec![Some(75.0), None],
                ..Default::default()
            },
            Candidate {
                general: Some(20.0),
                metrics: vec![Some(55.0), None],
                ..Default::default()
            },
            Candidate {
                price: Some(0.5),
                ..Default::default()
            },
        ];
        assert_eq!(select(&pool, true, false).unwrap().omitted, 1);
        let pool = [
            Candidate {
                price: Some(1.0),
                ..Default::default()
            },
            Candidate {
                price: Some(0.5),
                ..Default::default()
            },
        ];
        assert_eq!(select(&pool, true, true).unwrap().primary, 1);
        assert_eq!(select(&pool, true, false).unwrap().primary, 0);
    }

    #[test]
    fn cyclic_partial_evidence_cannot_empty_the_pool() {
        let row = |metrics| Candidate {
            metrics,
            ..Default::default()
        };
        let pool = [
            row(vec![
                Some(20.0),
                Some(20.0),
                Some(10.0),
                Some(10.0),
                None,
                None,
            ]),
            row(vec![
                Some(10.0),
                Some(10.0),
                None,
                None,
                Some(20.0),
                Some(20.0),
            ]),
            row(vec![
                None,
                None,
                Some(20.0),
                Some(20.0),
                Some(10.0),
                Some(10.0),
            ]),
        ];
        let choice = select(&pool, true, false).unwrap();
        assert_eq!(choice.omitted, 0);
        assert_eq!(choice.first, [0, 1, 2]);
    }
}
