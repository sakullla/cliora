//! ACP "used" is context occupancy. Cost is session cumulative, while
//! turnUsage (when supplied) is a snapshot of just the active prompt.
//! Keep the three independent so compaction never manufactures a bill.

use super::capabilities::AcpUsage;
use crate::team::UsageDelta;

pub(super) fn cost_delta_usd(usage: &AcpUsage, watermark: &mut f64) -> f64 {
    let Some(cost) = usage.cost.as_ref().filter(|cost| {
        cost.currency.eq_ignore_ascii_case("USD")
            && cost.amount.is_finite()
            && cost.amount > *watermark
    }) else {
        return 0.0;
    };
    let delta = cost.amount - *watermark;
    *watermark = cost.amount;
    delta
}

// Values must survive SQLite INTEGER and JSON round trips. Ignore malformed
// counters independently, so they cannot suppress an accompanying cost update.
fn counter(value: u64) -> bool {
    value < (1 << 53)
}

pub(super) fn accumulate(
    pending: Option<&mut UsageDelta>,
    usage: &AcpUsage,
    previous: Option<u64>,
    cost_usd: f64,
) -> UsageDelta {
    let mut context_growth = usage.used.saturating_sub(previous.unwrap_or(0));
    if !counter(context_growth) {
        context_growth = 0;
    }
    if let Some(pending) = pending {
        pending.context_growth = pending.context_growth.saturating_add(context_growth);
        if let Some(meta) = &usage.meta {
            // Repeated snapshots need not include both sides. Preserve the
            // previous value for an omitted side, including an explicit zero.
            if let Some(input) = meta.turn_input_tokens.filter(|n| counter(*n)) {
                pending.turn_input = Some(input);
            }
            if let Some(output) = meta.turn_output_tokens.filter(|n| counter(*n)) {
                pending.turn_output = Some(output);
            }
        }
        if cost_usd == 0.0 {
            return UsageDelta::default();
        }
        context_growth = std::mem::take(&mut pending.context_growth);
    }
    // Persist a cost immediately to enforce the soft cap before more work is
    // issued. Turn counters stay buffered until the matching turn settles.
    UsageDelta {
        context_growth,
        cost_usd,
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use super::super::capabilities::{AcpCost, AcpUsageMeta};
    use super::*;

    fn usage(used: u64) -> AcpUsage {
        AcpUsage {
            used,
            size: 100_000,
            cost: None,
            meta: None,
        }
    }

    #[test]
    fn repeated_usage_snapshots_flush_only_once_per_turn_and_preserve_omitted_sides() {
        let mut pending = UsageDelta::default();
        for n in 1..=1000 {
            let mut report = usage(n);
            report.meta = Some(AcpUsageMeta {
                turn_input_tokens: (n <= 500).then_some(600),
                turn_output_tokens: (n > 500).then_some(n - 1),
                ..Default::default()
            });
            assert_eq!(
                accumulate(Some(&mut pending), &report, Some(n - 1), 0.0),
                UsageDelta::default()
            );
        }
        assert_eq!(pending.context_growth, 1000);
        assert_eq!(pending.turn_input, Some(600));
        assert_eq!(pending.turn_output, Some(999));
        assert_eq!(
            accumulate(Some(&mut pending), &usage(400), Some(1000), 0.1),
            UsageDelta {
                context_growth: 1000,
                cost_usd: 0.1,
                ..Default::default()
            }
        );
        assert_eq!(pending.context_growth, 0);
        assert_eq!(pending.turn_output, Some(999));
    }

    #[test]
    fn no_turn_does_not_invent_turn_counters_and_invalid_counts_do_not_block_budget() {
        let mut report = usage(u64::MAX);
        report.meta = Some(AcpUsageMeta {
            turn_input_tokens: Some(u64::MAX),
            turn_output_tokens: Some(0),
            ..Default::default()
        });
        let cost_only = UsageDelta {
            cost_usd: 0.5,
            ..Default::default()
        };
        assert_eq!(accumulate(None, &report, None, 0.5), cost_only);
        let mut pending = UsageDelta::default();
        assert_eq!(
            accumulate(Some(&mut pending), &report, None, 0.5),
            cost_only
        );
        assert_eq!(pending.turn_input, None);
        assert_eq!(pending.turn_output, Some(0));
    }

    #[test]
    fn only_advancing_usd_reports_change_the_cost_watermark() {
        let mut watermark = 0.0;
        for (currency, amount, expected) in [
            ("usd", 1.5, 1.5),
            ("USD", 1.5, 0.0),
            ("USD", 0.2, 0.0),
            ("EUR", 9.0, 0.0),
            ("$", 9.0, 0.0),
            ("", 9.0, 0.0),
            ("USD", f64::INFINITY, 0.0),
            ("USD", 2.0, 0.5),
        ] {
            let mut report = usage(0);
            report.cost = Some(AcpCost {
                amount,
                currency: currency.into(),
            });
            assert_eq!(cost_delta_usd(&report, &mut watermark), expected);
        }
    }
}
