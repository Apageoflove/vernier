use napi::bindgen_prelude::{Float32Array, Float64Array, Uint8Array, Uint32Array};
use napi_derive::napi;
use vernier_kernel::index::{Plan, similarities};

#[napi]
pub fn memory_buckets(vector: Float32Array) -> Vec<u32> {
    vernier_kernel::memory::buckets(&vector).into()
}

#[napi]
pub fn memory_similarity(query: Float32Array, rows: Vec<Float32Array>) -> f64 {
    vernier_kernel::memory::similarity(&query, rows.iter().map(|row| &row[..]))
}

#[napi]
pub struct SearchIndex(Plan);

#[napi]
impl SearchIndex {
    #[napi(constructor)]
    pub fn new(width: u32) -> napi::Result<Self> {
        Plan::new(width as usize)
            .map(Self)
            .ok_or_else(|| napi::Error::from_reason("Invalid bucket vector"))
    }
    #[napi]
    pub fn project(&self, batch: Vec<Float32Array>) -> napi::Result<Uint32Array> {
        if batch.len() > 128 {
            return Err(napi::Error::from_reason("Oversized bucket batch"));
        }
        let mut result = Vec::with_capacity(batch.len() * 18);
        for row in batch {
            result.extend(
                self.0
                    .project(&row)
                    .ok_or_else(|| napi::Error::from_reason("Invalid bucket vector"))?,
            );
        }
        Ok(result.into())
    }
}

#[napi]
pub fn dot_batch(
    records: Vec<Uint8Array>,
    queries: Vec<Float32Array>,
) -> napi::Result<Float64Array> {
    if queries.is_empty() || queries.len() > 16 || records.len() > 256 {
        return Err(napi::Error::from_reason("Invalid retrieval batch"));
    }
    let views: Vec<&[f32]> = queries.iter().map(|row| &row[..]).collect();
    let mut result = vec![0.0; queries.len() * records.len()];
    for (bytes, output) in records.iter().zip(result.chunks_exact_mut(queries.len())) {
        if !similarities(bytes, &views, output) {
            return Err(napi::Error::from_reason("Invalid retrieval dimensions"));
        }
    }
    Ok(result.into())
}
