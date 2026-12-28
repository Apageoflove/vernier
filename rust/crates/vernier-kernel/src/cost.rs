use crate::safe_count;
use std::collections::HashSet;

pub struct Leg {
    pub stage: String,
    pub prompt: f64,
    pub completion: f64,
    pub cache_read: Option<f64>,
    pub cache_write: Option<f64>,
    pub reasoning_rate: Option<f64>,
    pub input: f64,
    pub read: f64,
    pub write: f64,
    pub output: f64,
    pub reasoning: f64,
    pub calls: f64,
    pub retry: f64,
    pub rework: f64,
}

#[derive(Default, Debug)]
pub struct Forecast {
    pub stages: [f64; 6],
    pub components: [f64; 5],
    pub assumed: Vec<&'static str>,
    pub micros: f64,
}

fn rate(value: f64) -> bool {
    value.is_finite() && value >= 0.0
}

pub fn forecast(legs: impl IntoIterator<Item = Leg>) -> Option<Forecast> {
    let mut bill = Forecast::default();
    for leg in legs {
        let stage = match leg.stage.as_str() {
            "main" => 0,
            "handoff" => 1,
            "expert" => 2,
            "verify" => 3,
            _ => return None,
        };
        let read = leg.cache_read.unwrap_or(leg.prompt);
        let write = leg.cache_write.unwrap_or(leg.prompt);
        let reasoning = leg.reasoning_rate.unwrap_or(leg.completion);
        if ![leg.prompt, leg.completion, read, write, reasoning]
            .into_iter()
            .all(rate)
            || ![
                leg.input,
                leg.read,
                leg.write,
                leg.output,
                leg.reasoning,
                leg.calls,
            ]
            .into_iter()
            .all(safe_count)
            || leg.calls == 0.0
            || leg.read + leg.write > leg.input
            || leg.reasoning > leg.output
            || !(0.0..=1.0).contains(&leg.retry)
            || !(0.0..=1.0).contains(&leg.rework)
        {
            return None;
        }
        for (name, count, price) in [
            ("cacheRead", leg.read, leg.cache_read),
            ("cacheWrite", leg.write, leg.cache_write),
            ("reasoning", leg.reasoning, leg.reasoning_rate),
        ] {
            if count > 0.0 && price.is_none() && !bill.assumed.contains(&name) {
                bill.assumed.push(name);
            }
        }
        let parts = [
            (leg.input - leg.read - leg.write) * leg.prompt,
            leg.read * read,
            leg.write * write,
            (leg.output - leg.reasoning) * leg.completion,
            leg.reasoning * reasoning,
        ];
        let base = parts.iter().sum::<f64>() * leg.calls;
        bill.stages[stage] += base;
        bill.stages[4] += base * leg.retry;
        bill.stages[5] += base * leg.rework * (1.0 + leg.retry);
        for (total, part) in bill.components.iter_mut().zip(parts) {
            *total += part * leg.calls * (1.0 + leg.retry) * (1.0 + leg.rework);
        }
    }
    bill.micros = (bill.stages.iter().sum::<f64>() * 1e6).ceil();
    safe_count(bill.micros).then_some(bill)
}

pub struct Receipt {
    pub id: Vec<u16>,
    pub source: Option<String>,
    pub currency: Option<String>,
    pub amount: Option<f64>,
}

pub fn settlement(steps: impl ExactSizeIterator<Item = Receipt>, expected: f64) -> Option<f64> {
    if steps.len() == 0 || steps.len() as f64 != expected {
        return None;
    }
    let mut seen = HashSet::with_capacity(steps.len());
    let mut total = 0.0;
    for step in steps {
        if step.source.as_deref() != Some("gateway")
            || step.currency.as_deref() != Some("USD")
            || !seen.insert(step.id)
        {
            return None;
        }
        total += step.amount.filter(|value| rate(*value))?;
    }
    total.is_finite().then_some(total)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Leg {
        Leg {
            stage: "main".into(),
            prompt: 1.0,
            completion: 2.0,
            cache_read: None,
            cache_write: None,
            reasoning_rate: None,
            input: 100.0,
            read: 30.0,
            write: 10.0,
            output: 40.0,
            reasoning: 20.0,
            calls: 2.0,
            retry: 0.25,
            rework: 0.5,
        }
    }

    #[test]
    fn inclusive_counts_and_retries_reconcile() {
        let bill = forecast([sample(), sample()]).unwrap();
        assert_eq!(bill.assumed, ["cacheRead", "cacheWrite", "reasoning"]);
        assert_eq!(bill.micros, 1_350_000_000.0);
        assert_eq!(bill.components.iter().sum::<f64>(), 1350.0);
        for invalid in [
            Leg {
                read: 91.0,
                ..sample()
            },
            Leg {
                retry: f64::NAN,
                ..sample()
            },
            Leg {
                prompt: f64::MAX,
                ..sample()
            },
            Leg {
                calls: 0.5,
                ..sample()
            },
        ] {
            assert!(forecast([invalid]).is_none());
        }
    }

    #[test]
    fn receipt_identity_and_missing_values() {
        let receipt = |amount| Receipt {
            id: vec![0xd800],
            source: Some("gateway".into()),
            currency: Some("USD".into()),
            amount,
        };
        assert_eq!(settlement([receipt(Some(0.0))].into_iter(), 1.0), Some(0.0));
        assert_eq!(settlement([receipt(None)].into_iter(), 1.0), None);
        assert_eq!(
            settlement([receipt(Some(1.0)), receipt(Some(1.0))].into_iter(), 2.0),
            None
        );
    }
}
