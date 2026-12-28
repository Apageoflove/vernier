use crate::safe_count;

#[derive(Clone, Copy, Debug)]
pub struct Amounts {
    pub requests: f64,
    pub tokens: f64,
    pub micros: f64,
}

impl Amounts {
    fn values(self) -> [f64; 3] {
        [self.requests, self.tokens, self.micros]
    }
}

pub struct Budget {
    pub limit: Amounts,
    pub protected: Amounts,
    pub spent: Amounts,
    pub held: Amounts,
}

impl Budget {
    pub fn permits(&self, debit: Amounts, main: bool) -> bool {
        let limit = self.limit.values();
        let protected = self.protected.values();
        let spent = self.spent.values();
        let held = self.held.values();
        let requested = debit.values();
        if debit.requests != 1.0 || debit.tokens < 1.0 {
            return false;
        }
        (0..3).all(|index| {
            let sum = [
                spent[index],
                held[index],
                if main { 0.0 } else { protected[index] },
                requested[index],
            ];
            safe_count(limit[index])
                && sum.into_iter().all(safe_count)
                && sum.into_iter().map(|count| count as u64).sum::<u64>() <= limit[index] as u64
        })
    }
}

#[derive(Debug, PartialEq)]
pub enum Outcome {
    Duplicate,
    Conflict,
    Ceiling,
    Frozen,
    Settled,
}

pub struct Settlement {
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

impl Settlement {
    pub fn outcome(&self) -> Outcome {
        let replaceable = self.allow_ceiling && self.capped;
        if self.same {
            Outcome::Duplicate
        } else if self.previous && !replaceable {
            Outcome::Conflict
        } else if self.missing && self.allow_ceiling {
            if replaceable {
                Outcome::Duplicate
            } else {
                Outcome::Ceiling
            }
        } else if self.missing
            || !self.model_matches
            || !safe_count(self.tokens)
            || self.tokens < 1.0
            || !safe_count(self.micros)
            || (!self.measured
                && !(self.tokens <= self.reserved_tokens && self.micros <= self.reserved_micros))
        {
            Outcome::Frozen
        } else {
            Outcome::Settled
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spend_and_hold_leave_the_main_reserve_intact() {
        let debit = Amounts {
            requests: 1.0,
            tokens: 15.0,
            micros: 0.0,
        };
        let mut account = Budget {
            limit: Amounts {
                requests: 4.0,
                tokens: 60.0,
                micros: 0.0,
            },
            protected: debit,
            held: debit,
            spent: debit,
        };
        assert!(account.permits(debit, false));
        account.held.tokens += 1.0;
        assert!(!account.permits(debit, false));
        assert!(account.permits(debit, true));
        account.held.tokens = f64::NAN;
        assert!(!account.permits(debit, true));
    }

    #[test]
    fn only_a_provisional_ceiling_can_be_replaced() {
        let mut event = Settlement {
            previous: false,
            same: false,
            capped: false,
            allow_ceiling: true,
            missing: true,
            model_matches: true,
            measured: false,
            reserved_tokens: 10.0,
            reserved_micros: 2.0,
            tokens: 3.0,
            micros: 1.0,
        };
        assert_eq!(event.outcome(), Outcome::Ceiling);
        event.previous = true;
        event.capped = true;
        assert_eq!(event.outcome(), Outcome::Duplicate);
        event.missing = false;
        assert_eq!(event.outcome(), Outcome::Settled);
        event.tokens = 11.0;
        assert_eq!(event.outcome(), Outcome::Frozen);
        event.measured = true;
        assert_eq!(event.outcome(), Outcome::Settled);
        event.model_matches = false;
        assert_eq!(event.outcome(), Outcome::Frozen);
        event.capped = false;
        assert_eq!(event.outcome(), Outcome::Conflict);
    }
}
