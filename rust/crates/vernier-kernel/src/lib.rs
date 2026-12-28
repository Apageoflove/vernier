#![forbid(unsafe_code)]

pub mod alignment;
pub mod budget;
pub mod context;
pub mod continuation;
pub mod cost;
pub mod index;
pub mod memory;
pub mod routing;

fn safe_count(value: f64) -> bool {
    (0.0..=9_007_199_254_740_991.0).contains(&value) && value.fract() == 0.0
}
