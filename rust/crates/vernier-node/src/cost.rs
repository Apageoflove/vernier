use napi::bindgen_prelude::{Float64Array, Utf16String};
use napi_derive::napi;
use vernier_kernel::cost;

#[napi(object)]
pub struct Rates {
    pub prompt: f64,
    pub completion: f64,
    pub cache_read: Option<f64>,
    pub cache_write: Option<f64>,
    pub reasoning: Option<f64>,
}

#[napi(object)]
pub struct Load {
    pub input: f64,
    pub read: f64,
    pub write: f64,
    pub output: f64,
    pub reasoning: f64,
    pub calls: f64,
    pub retry: f64,
    pub rework: f64,
}

/// One shared tariff, five inclusive usage counters per observation, two results per row.
#[napi]
pub fn forecast_peers(rates: Rates, rows: Float64Array) -> napi::Result<Float64Array> {
    if !rows.len().is_multiple_of(5) {
        return Err(napi::Error::from_reason("Invalid usage batch"));
    }
    let mut output = Vec::with_capacity(rows.len() / 5 * 2);
    for row in rows.chunks_exact(5) {
        let quote = cost::forecast([cost::Leg {
            stage: "main".into(),
            prompt: rates.prompt,
            completion: rates.completion,
            cache_read: rates.cache_read,
            cache_write: rates.cache_write,
            reasoning_rate: rates.reasoning,
            input: row[0],
            read: row[1],
            write: row[2],
            output: row[3],
            reasoning: row[4],
            calls: 1.0,
            retry: 0.0,
            rework: 0.0,
        }]);
        match quote {
            None => output.extend([-1.0, 0.0]),
            Some(quote) => {
                let mut mask = 0;
                for (bit, field) in ["cacheRead", "cacheWrite", "reasoning"].iter().enumerate() {
                    if quote.assumed.contains(field) {
                        mask |= 1 << bit;
                    }
                }
                output.extend([quote.micros, f64::from(mask)]);
            }
        }
    }
    Ok(output.into())
}

#[napi(object, use_nullable = true)]
pub struct ForecastLeg {
    pub stage: String,
    pub tariff: Option<Rates>,
    pub load: Load,
}

#[napi(object)]
pub struct Quote {
    pub micros: f64,
    pub stages: Vec<f64>,
    pub components: Vec<f64>,
    pub assumed: Vec<String>,
}

#[napi]
pub fn forecast(legs: Vec<ForecastLeg>) -> Option<Quote> {
    let legs = legs
        .into_iter()
        .map(|leg| {
            let rates = leg.tariff?;
            let load = leg.load;
            Some(cost::Leg {
                stage: leg.stage,
                prompt: rates.prompt,
                completion: rates.completion,
                cache_read: rates.cache_read,
                cache_write: rates.cache_write,
                reasoning_rate: rates.reasoning,
                input: load.input,
                read: load.read,
                write: load.write,
                output: load.output,
                reasoning: load.reasoning,
                calls: load.calls,
                retry: load.retry,
                rework: load.rework,
            })
        })
        .collect::<Option<Vec<_>>>()?;
    let bill = cost::forecast(legs)?;
    Some(Quote {
        micros: bill.micros,
        stages: bill.stages.to_vec(),
        components: bill.components.to_vec(),
        assumed: bill.assumed.into_iter().map(str::to_owned).collect(),
    })
}

#[napi(object, use_nullable = true)]
pub struct Step {
    pub id: Utf16String,
    pub cost_source: Option<String>,
    pub currency: Option<String>,
    pub cost: Option<f64>,
}

#[napi]
pub fn settlement(steps: Vec<Step>, expected: f64) -> Option<f64> {
    let receipts = steps.into_iter().map(|step| cost::Receipt {
        id: step.id.to_vec(),
        source: step.cost_source,
        currency: step.currency,
        amount: step.cost,
    });
    cost::settlement(receipts, expected)
}
