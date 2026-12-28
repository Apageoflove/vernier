use napi::bindgen_prelude::Utf16String;
use napi_derive::napi;
use vernier_kernel::routing::{Candidate, select};

#[napi(object)]
pub struct Route {
    pub tier: i32,
    pub metered: bool,
    pub family: Utf16String,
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

#[napi(object)]
pub struct Choice {
    pub primary: u32,
    pub alternate: Option<u32>,
    pub first: Vec<u32>,
    pub omitted: u32,
}

#[napi]
pub fn select_route(rows: Vec<Route>, quality_first: bool, specialist: bool) -> Option<Choice> {
    let pool: Vec<_> = rows
        .into_iter()
        .map(|row| Candidate {
            tier: row.tier,
            metered: row.metered,
            family: row.family.to_vec(),
            utility: row.utility,
            merit: row.merit,
            band: row.band,
            price: row.price,
            samples: row.samples,
            successes: row.successes,
            last_failure: row.last_failure,
            general: row.general,
            metrics: row.metrics,
        })
        .collect();
    let choice = select(&pool, quality_first, specialist)?;
    Some(Choice {
        primary: choice.primary as u32,
        alternate: choice.alternate.map(|index| index as u32),
        first: choice.first.into_iter().map(|index| index as u32).collect(),
        omitted: choice.omitted as u32,
    })
}
