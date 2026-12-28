use napi::bindgen_prelude::{Float32Array, Uint8Array};
use napi_derive::napi;
use vernier_kernel::alignment::{Alignment, View};

#[napi(object)]
pub struct QueryView {
    pub topic: Float32Array,
    pub corrected: Float32Array,
}

#[napi(object)]
pub struct Scores {
    pub topics: Vec<f64>,
    pub corrected: Vec<f64>,
    pub background: Option<f64>,
    pub subject: Option<f64>,
}

#[napi]
pub struct PassageScorer(Alignment);

#[napi]
impl PassageScorer {
    #[napi(constructor)]
    pub fn new(
        center: Float32Array,
        direction: Float32Array,
        queries: Vec<QueryView>,
        background: Option<Float32Array>,
        subject: Option<Float32Array>,
    ) -> Self {
        Self(Alignment {
            center: center.to_vec(),
            direction: direction.to_vec(),
            queries: queries
                .into_iter()
                .map(|view| View {
                    topic: view.topic.to_vec(),
                    corrected: view.corrected.to_vec(),
                })
                .collect(),
            background: background.map(|row| row.to_vec()),
            subject: subject.map(|row| row.to_vec()),
        })
    }

    #[napi]
    pub fn score(&self, bytes: Uint8Array) -> Option<Scores> {
        self.0.score(&bytes).map(|scores| Scores {
            topics: scores.topics,
            corrected: scores.corrected,
            background: scores.background,
            subject: scores.subject,
        })
    }
}
