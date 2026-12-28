#![forbid(unsafe_code)]

pub mod agent;
#[cfg(feature = "desktop")]
pub mod annotation;
pub mod db;
pub mod files;
pub mod gateway;
pub mod lease;
#[cfg(feature = "desktop")]
pub mod ui;

pub fn id() -> String {
    let mut b = [0; 16];
    getrandom::fill(&mut b).expect("cannot access OS random generator");
    u128::from_le_bytes(b).to_string()
}

pub fn clip(text: &str, n: usize) -> &str {
    &text[..text.floor_char_boundary(n.min(text.len()))]
}
