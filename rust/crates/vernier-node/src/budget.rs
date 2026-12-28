use napi_derive::napi;
use vernier_kernel::budget::{Amounts, Budget, Outcome, Settlement};

#[napi(object)]
pub struct Amount {
    pub requests: f64,
    pub tokens: f64,
    #[napi(js_name = "microUSD")]
    pub micros: f64,
}

impl From<Amount> for Amounts {
    fn from(value: Amount) -> Self {
        Amounts {
            requests: value.requests,
            tokens: value.tokens,
            micros: value.micros,
        }
    }
}

#[napi]
pub fn permits_debit(
    limit: Amount,
    protected: Amount,
    spent: Amount,
    held: Amount,
    debit: Amount,
    main: bool,
) -> bool {
    let budget = Budget {
        limit: limit.into(),
        protected: protected.into(),
        spent: spent.into(),
        held: held.into(),
    };
    budget.permits(debit.into(), main)
}

#[napi(object)]
pub struct ReceiptState {
    pub previous: bool,
    pub same: bool,
    pub capped: bool,
    pub allow_ceiling: bool,
    pub missing: bool,
    pub model_matches: bool,
    pub measured: bool,
    pub reserved_tokens: f64,
    pub reserved_micros: f64,
    pub tokens: f64,
    pub micros: f64,
}

#[napi]
pub fn receipt_outcome(state: ReceiptState) -> &'static str {
    let event = Settlement {
        previous: state.previous,
        same: state.same,
        capped: state.capped,
        allow_ceiling: state.allow_ceiling,
        missing: state.missing,
        model_matches: state.model_matches,
        measured: state.measured,
        reserved_tokens: state.reserved_tokens,
        reserved_micros: state.reserved_micros,
        tokens: state.tokens,
        micros: state.micros,
    };
    match event.outcome() {
        Outcome::Duplicate => "duplicate",
        Outcome::Conflict => "conflict",
        Outcome::Ceiling => "ceiling",
        Outcome::Frozen => "frozen",
        Outcome::Settled => "settled",
    }
}
