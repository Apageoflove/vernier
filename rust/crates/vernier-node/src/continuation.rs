use napi::bindgen_prelude::Utf16String;
use napi_derive::napi;
use vernier_kernel::continuation;

#[napi]
pub fn continuation_offsets(body: Utf16String) -> Vec<u32> {
    let (context, anchor) = continuation::offsets(&body);
    vec![context as u32, anchor as u32]
}
#[napi]
pub fn continuation_splice(body: Utf16String, chunk: Utf16String, child: bool) -> Option<u32> {
    continuation::splice(&body, &chunk, child).map(|n| n as u32)
}
#[napi]
pub fn handoff_due(tokens: f64, window: f64, last: Option<f64>, size: Option<f64>) -> bool {
    continuation::arm(tokens, window, last.zip(size))
}
