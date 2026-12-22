// SPDX-License-Identifier: GPL-2.0-or-later
//! Plan scalar loads and arithmetic with locally defined FPR inputs.

use powerpc_ir::{Register, ScalarKind, ScalarOp};

use crate::ScalarSpan;

#[cfg(test)]
#[path = "scalar_prefix_tests.rs"]
mod tests;

pub(crate) const MAX_RANGES: usize = 4;

/// Word loads sharing one stable GPR and one alignment check.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ScalarRange {
    /// Nonzero address register.
    pub base: Register,
    /// Smallest signed byte displacement.
    pub low: i16,
    /// Displacement of the first byte of the highest word. Widen both
    /// bounds before computing the byte count, which can reach 65,536.
    pub high: i16,
}

impl ScalarRange {
    pub(crate) fn new(base: Register, displacement: i16) -> Self {
        Self {
            base,
            low: displacement,
            high: displacement,
        }
    }

    pub(crate) fn insert(
        ranges: &mut [Self; MAX_RANGES],
        count: &mut usize,
        base: Register,
        displacement: i16,
    ) -> Option<()> {
        if let Some(range) = ranges[..*count].iter_mut().find(|r| r.base == base) {
            range.include(displacement)
        } else {
            *ranges.get_mut(*count)? = Self::new(base, displacement);
            *count += 1;
            Some(())
        }
    }

    fn include(&mut self, displacement: i16) -> Option<()> {
        // The effective address must be aligned. The base and displacement
        // can each be unaligned when their low bits cancel.
        if (displacement ^ self.low) & 3 != 0 {
            return None;
        }
        self.low = self.low.min(displacement);
        self.high = self.high.max(displacement);
        Some(())
    }
}

/// A bounded scalar span with no stores or incoming FPR dependencies.
///
/// The caller owns block boundaries, runtime memory and floating-point
/// guards, and any continuation after the supplied instructions.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ScalarPrefix<'a> {
    words: &'a [u32],
    span: ScalarSpan,
    ranges: [ScalarRange; MAX_RANGES],
    range_count: usize,
}

impl<'a> ScalarPrefix<'a> {
    /// Maximum number of guest instructions in one plan.
    pub const MAX_WORDS: usize = 64;

    /// Check the entire maximal span supplied by the caller. Reject the
    /// plan if any instruction would require shortening it.
    /// Require loads from one to four bases and at least two additions,
    /// subtractions or multiplications in total.
    #[must_use]
    pub fn new(words: &'a [u32]) -> Option<Self> {
        let (span, ranges, range_count) = Self::analyze(words)?;
        if span.fused != 0 {
            return None;
        }
        Some(Self {
            words,
            span,
            ranges,
            range_count,
        })
    }

    /// Measure the read-only part of a maximal scalar run in one analyzer
    /// entry. Leave any trailing stores in the original code. Return facts
    /// only, since a fused operation still needs rounding and exception
    /// proofs and cannot produce a [`ScalarPrefix`].
    #[must_use]
    pub fn before_stores(words: &[u32]) -> Option<ScalarSpan> {
        if words.len() > ScalarSpan::MAX_WORDS {
            return None;
        }
        let mut body = words;
        while let Some((&last, rest)) = body.split_last() {
            match ScalarOp::decode(last)? {
                ScalarOp::Store { .. } => body = rest,
                ScalarOp::Arithmetic { .. } => return Some(Self::analyze(body)?.0),
                ScalarOp::Load { .. } => return None,
            }
        }
        None
    }

    fn analyze(words: &[u32]) -> Option<(ScalarSpan, [ScalarRange; MAX_RANGES], usize)> {
        if words.len() > Self::MAX_WORDS {
            return None;
        }
        let span = ScalarSpan::prefix(words)?;
        if span.length != words.len()
            || span.inputs != 0
            || span.stores != 0
            || span.length - span.loads < 2
        {
            return None;
        }

        // With no incoming FPRs the first operation must be a load.
        let (&first, rest) = words.split_first()?;
        let ScalarOp::Load {
            base, displacement, ..
        } = ScalarOp::decode(first)?
        else {
            return None;
        };
        let mut ranges = [ScalarRange::new(base, displacement); MAX_RANGES];
        let mut range_count = 1;
        for &word in rest {
            match ScalarOp::decode(word)? {
                ScalarOp::Load {
                    base, displacement, ..
                } => {
                    ScalarRange::insert(&mut ranges, &mut range_count, base, displacement)?;
                }
                ScalarOp::Arithmetic {
                    kind: ScalarKind::Add | ScalarKind::Subtract | ScalarKind::Multiply,
                    ..
                } => {}
                op if op.is_fused() => {}
                _ => return None,
            }
        }
        Some((span, ranges, range_count))
    }

    /// All validated guest instructions in execution order.
    #[must_use]
    pub fn words(&self) -> &'a [u32] {
        self.words
    }

    /// Register provenance for the entire supplied span.
    #[must_use]
    pub fn span(&self) -> &ScalarSpan {
        &self.span
    }

    /// Guard intervals in order of first use of each base register.
    #[must_use]
    pub fn ranges(&self) -> &[ScalarRange] {
        &self.ranges[..self.range_count]
    }
}
