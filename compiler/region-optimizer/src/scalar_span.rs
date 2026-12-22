// SPDX-License-Identifier: GPL-2.0-or-later
//! Single-precision register provenance inside one straight-line span.

use powerpc_ir::{ScalarKind, ScalarOp};

#[cfg(test)]
#[path = "scalar_span_tests.rs"]
mod tests;

/// A prefix with no control transfer, update addressing or GPR writes.
///
/// These are structural facts about the successful path. A definition
/// within the span establishes the precision of a finite result only.
/// Neither a finite input, a safe store, nor a successful RAM access is
/// implied. Earlier exits may need every intermediate register value.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct ScalarSpan {
    /// Number of guest instructions before the first unsupported word.
    pub length: usize,
    /// Non-updating word loads into both floating-point lanes.
    pub loads: usize,
    /// Non-updating stores from lane zero.
    pub stores: usize,
    /// Distinct GPRs supplying effective address bases, as a bit mask.
    pub bases: u32,
    /// FPRs read before their first local definition, including stores.
    pub inputs: u32,
    /// FPRs to publish on normal completion. Also includes overwritten inputs.
    pub outputs: u32,
    /// Output registers whose last definition is arithmetic. An intervening
    /// load can replace an arithmetic result without changing FI or FR.
    pub arithmetic_outputs: u32,
    /// Number of distinct locally defined FPRs read per operation, summed.
    pub forwarded: u32,
    /// Multiplies including fused forms.
    pub products: usize,
    /// Products with a locally defined C operand before the operation.
    pub local_factors: usize,
    /// Subset whose last C definition was a load, including repeated uses.
    pub loaded_factors: usize,
    /// Products with local A and C, regardless of the fused addend's origin.
    /// Both factors still require a finite-value proof for an exact product.
    pub local_pairs: usize,
    /// Fused multiply-add or multiply-subtract instructions, including negated forms.
    pub fused: usize,
    /// Fused instructions with all three operands locally defined.
    pub local_fused: usize,
    /// Number of FI/FR writers, including intermediate results.
    pub flag_writes: usize,
    /// Index of the final FI/FR writer on a finite, nonexceptional path.
    /// `fmuls` clears both. `fmadds` sets FI from the unrounded value
    /// and clears FR. FPRF and exceptional exits need separate handling.
    pub last_flag_write: Option<usize>,
    /// A later load could observe an earlier store, even through another base.
    pub load_after_store: bool,
}

impl ScalarSpan {
    /// Upper bound imposed by the analyzer snapshot.
    pub const MAX_WORDS: usize = 264;

    /// Consume the longest eligible prefix. The caller supplies one analyzer
    /// block and must restart with empty facts at every independent entry.
    #[must_use]
    pub fn prefix(words: &[u32]) -> Option<Self> {
        if words.len() > Self::MAX_WORDS {
            return None;
        }
        let mut span = Self::default();
        for &word in words {
            let Some(op) = ScalarOp::decode(word) else {
                break;
            };
            // Always consume inputs before defining the destination. In
            // particular, a multiply can overwrite its own C operand.
            let external = op.inputs() & !span.outputs;
            span.inputs |= external;
            span.forwarded += (op.inputs() & span.outputs).count_ones();
            match op {
                ScalarOp::Load { base, .. } => {
                    span.load_after_store |= span.stores > 0;
                    span.loads += 1;
                    span.bases |= 1 << base.index();
                }
                ScalarOp::Store { base, .. } => {
                    span.stores += 1;
                    span.bases |= 1 << base.index();
                }
                ScalarOp::Arithmetic { a, c, kind, .. } => {
                    if matches!(kind, ScalarKind::Multiply | ScalarKind::MultiplyAdd) {
                        span.flag_writes += 1;
                        span.last_flag_write = Some(span.length);
                    }
                    if let Some(factor) = c {
                        span.products += 1;
                        let local = span.outputs & (1 << factor) != 0;
                        span.local_factors += usize::from(local);
                        span.loaded_factors +=
                            usize::from(local && span.arithmetic_outputs & (1 << factor) == 0);
                        span.local_pairs += usize::from(local && span.outputs & (1 << a) != 0);
                    }
                    if op.is_fused() {
                        span.fused += 1;
                        span.local_fused += usize::from(external == 0);
                    }
                }
            }
            if let Some(target) = op.output() {
                let destination = 1 << target;
                span.outputs |= destination;
                if matches!(op, ScalarOp::Arithmetic { .. }) {
                    span.arithmetic_outputs |= destination;
                } else {
                    span.arithmetic_outputs &= !destination;
                }
            }
            span.length += 1;
        }
        (span.length > 0).then_some(span)
    }
}
