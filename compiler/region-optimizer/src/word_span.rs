// SPDX-License-Identifier: GPL-2.0-or-later
//! Find a straight-line prefix whose word accesses share one stable base.

use powerpc_ir::{CallOp, IntegerOp, Register};

#[cfg(test)]
#[path = "word_span_tests.rs"]
mod tests;

/// A prefix beginning and ending with a non-updating `lwz` or `stw`.
///
/// The caller must verify that this prefix stays in one basic block and
/// check alignment and bounds at the lowest effective address before
/// the first effect. Preserve guest order, including repeated addresses
/// and read-after-write aliases.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct WordSpan {
    base: Register,
    minimum: i16,
    maximum: i16,
    length: usize,
    accesses: usize,
    loads: usize,
    adjacent: usize,
}

impl WordSpan {
    /// Maximum number of input instructions, including any unused suffix.
    pub const MAX_WORDS: usize = 264;

    /// Take the longest eligible prefix of this block, or `None` if the
    /// input exceeds the bound or does not start with an eligible access.
    /// Integer assignments may read the base but may never replace it.
    #[must_use]
    pub fn prefix(words: &[u32]) -> Option<Self> {
        if words.len() > Self::MAX_WORDS {
            return None;
        }
        let (base, displacement, load) = access(*words.first()?)?;
        let mut span = Self {
            base,
            minimum: displacement,
            maximum: displacement,
            length: 1,
            accesses: 1,
            loads: usize::from(load),
            adjacent: 1,
        };
        let mut run = 1;
        for (i, &word) in words.iter().enumerate().skip(1) {
            if let Some(op) = IntegerOp::decode(word) {
                if op.destination == base {
                    break;
                }
                run = 0;
                continue;
            }
            let Some((address, displacement, load)) = access(word) else {
                break;
            };
            // Equal low bits let one alignment test cover every word.
            // Neither the base nor the displacements need be aligned.
            if address != base || (displacement ^ span.minimum) & 3 != 0 {
                break;
            }
            // Commit intervening arithmetic only when another access fits.
            span.length = i + 1;
            span.minimum = span.minimum.min(displacement);
            span.maximum = span.maximum.max(displacement);
            span.accesses += 1;
            span.loads += usize::from(load);
            run += 1;
            span.adjacent = span.adjacent.max(run);
        }
        Some(span)
    }

    /// Number of guest instructions through the last selected access.
    #[must_use]
    pub fn length(&self) -> usize {
        self.length
    }

    /// Number of word loads and stores.
    #[must_use]
    pub fn accesses(&self) -> usize {
        self.accesses
    }

    /// Number of word loads.
    #[must_use]
    pub fn loads(&self) -> usize {
        self.loads
    }

    /// Longest run of accesses uninterrupted by integer assignments.
    /// Addresses need not be consecutive or distinct.
    #[must_use]
    pub fn adjacent(&self) -> usize {
        self.adjacent
    }

    /// Nonzero GPR used for every effective address.
    #[must_use]
    pub fn base(&self) -> Register {
        self.base
    }

    /// Smallest signed byte displacement. Add it to the base with
    /// wrapping arithmetic before testing the effective address.
    #[must_use]
    pub fn minimum(&self) -> i16 {
        self.minimum
    }

    /// Bytes from the lowest address through the last byte of the highest
    /// word, including gaps. Widen first because this can reach 65,536.
    #[must_use]
    pub fn span(&self) -> u32 {
        (i32::from(self.maximum) - i32::from(self.minimum) + 4) as u32
    }
}

// Return the base, signed displacement and whether this is a load.
fn access(word: u32) -> Option<(Register, i16, bool)> {
    match CallOp::decode(word)? {
        CallOp::Load(load) if load.source != Some(load.destination) => {
            Some((load.source?, load.displacement, true))
        }
        CallOp::Store {
            base: Some(base),
            displacement,
            update: false,
            ..
        } => Some((base, displacement, false)),
        _ => None,
    }
}
