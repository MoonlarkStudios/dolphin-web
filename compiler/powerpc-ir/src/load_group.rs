// SPDX-License-Identifier: GPL-2.0-or-later
//! Consecutive word loads that preserve their common address register.

use crate::{LoadWord, Register, Second};

#[cfg(test)]
#[path = "load_group_tests.rs"]
mod tests;

const MAX_LOADS: usize = 4;

/// Two to four non-updating D-form `lwz` instructions in execution order.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LoadGroup {
    base: Register,
    loads: [LoadWord; MAX_LOADS],
    count: usize,
    minimum: i16,
    maximum: i16,
}

impl LoadGroup {
    /// Decode consecutive numeric instruction words. All must read the same
    /// nonzero base without writing it. Destinations and offsets may repeat.
    #[must_use]
    pub fn decode(words: &[u32]) -> Option<Self> {
        if !(2..=MAX_LOADS).contains(&words.len()) {
            return None;
        }
        let first = load(words[0])?;
        let base = first.source?;
        let mut loads = [first; MAX_LOADS];
        let mut minimum = first.displacement;
        let mut maximum = minimum;
        for (slot, &word) in loads[1..].iter_mut().zip(&words[1..]) {
            let next = load(word)?;
            if next.source != Some(base) {
                return None;
            }
            minimum = minimum.min(next.displacement);
            maximum = maximum.max(next.displacement);
            *slot = next;
        }
        Some(Self {
            base,
            loads,
            count: words.len(),
            minimum,
            maximum,
        })
    }

    /// Register read to form each effective address.
    #[must_use]
    pub fn base(&self) -> Register {
        self.base
    }

    /// Loads in original program order, independent of address order.
    #[must_use]
    pub fn loads(&self) -> &[LoadWord] {
        &self.loads[..self.count]
    }

    /// Smallest signed byte displacement in this group.
    #[must_use]
    pub fn minimum(&self) -> i16 {
        self.minimum
    }

    /// Largest signed byte displacement in this group.
    #[must_use]
    pub fn maximum(&self) -> i16 {
        self.maximum
    }
}

fn load(word: u32) -> Option<LoadWord> {
    let Second::LoadWord(load) = Second::decode(word).ok()? else {
        return None;
    };
    (load.source != Some(load.destination)).then_some(load)
}
