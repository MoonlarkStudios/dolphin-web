// SPDX-License-Identifier: GPL-2.0-or-later
//! Plan a read-only run of single-precision operations inside one block.

use powerpc_ir::ScalarOp;

use crate::scalar_prefix::MAX_RANGES;
use crate::{ScalarPrefix, ScalarRange, ScalarSpan};

#[cfg(test)]
#[path = "scalar_run_tests.rs"]
mod tests;

/// A bounded run of loads and arithmetic, including fused operations.
///
/// The caller must verify the block boundaries and all live inputs at
/// the insertion point. The plan makes no assumption about the precision
/// of incoming FPRs or the validity of any guest address.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ScalarRun<'a> {
    words: &'a [u32],
    span: ScalarSpan,
    ranges: Option<[ScalarRange; MAX_RANGES]>,
    range_count: usize,
}

impl<'a> ScalarRun<'a> {
    /// Maximum number of guest operations in one speculative run.
    pub const MAX_WORDS: usize = ScalarPrefix::MAX_WORDS;

    /// Accept a whole run containing at least two arithmetic operations.
    /// Require at most four address bases, each with word-congruent offsets.
    #[must_use]
    pub fn new(words: &'a [u32]) -> Option<Self> {
        if !(2..=Self::MAX_WORDS).contains(&words.len()) {
            return None;
        }
        let span = ScalarSpan::prefix(words)?;
        if span.length != words.len() || span.stores != 0 || span.length - span.loads < 2 {
            return None;
        }

        // A purely arithmetic run needs no memory guards or dummy base.
        let mut ranges = None;
        let mut range_count = 0;
        for &word in words {
            if let ScalarOp::Load {
                base, displacement, ..
            } = ScalarOp::decode(word)?
            {
                let slots = ranges
                    .get_or_insert_with(|| [ScalarRange::new(base, displacement); MAX_RANGES]);
                ScalarRange::insert(slots, &mut range_count, base, displacement)?;
            }
        }
        Some(Self {
            words,
            span,
            ranges,
            range_count,
        })
    }

    /// Validated instructions in execution order.
    #[must_use]
    pub fn words(&self) -> &'a [u32] {
        self.words
    }

    /// Register provenance and the final FI/FR writer.
    #[must_use]
    pub fn span(&self) -> &ScalarSpan {
        &self.span
    }

    /// Required RAM intervals, ordered by the first load using each base.
    #[must_use]
    pub fn ranges(&self) -> &[ScalarRange] {
        match &self.ranges {
            Some(ranges) => &ranges[..self.range_count],
            None => &[],
        }
    }
}
