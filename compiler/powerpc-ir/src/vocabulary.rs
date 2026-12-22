// SPDX-License-Identifier: GPL-2.0-or-later
//! Estimate the instruction families needed to translate whole source ranges.

use crate::{Condition, Region, Second};

#[cfg(test)]
#[path = "vocabulary_tests.rs"]
mod tests;

/// Cumulative instruction families, in order of increasing coverage.
/// The numeric values are part of the diagnostic worker interface.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
#[repr(u32)]
pub enum Vocabulary {
    /// Exactly the integer region accepted by the direct emitter.
    Direct = 1,
    /// Immediate adds, OR and XOR, relative `b` and simple relative `bc`.
    Immediate = 2,
    /// Also the canonical unconditional `blr`.
    Return = 3,
    /// Also signed and unsigned 32-bit comparisons.
    Compare = 4,
    /// Also single-register integer D-form accesses without base updates.
    Memory = 5,
    /// Also calls, counter tests, absolute branches and LR/CTR transfers.
    Control = 6,
    /// Also common integer, rotate, CR and other integer memory operations.
    Integer = 7,
    /// Also common scalar floating-point operations and memory accesses.
    Floating = 8,
    /// Also common paired-single operations and quantized memory accesses.
    Paired = 9,
    /// At least one instruction outside the listed families.
    Other = 10,
}

/// Classify all numeric PowerPC words in a contiguous range starting at `entry`.
///
/// Returns `None` for an empty or unaligned range, a wrapping exclusive
/// end, or more than 4096 words. Only `Direct` checks the region shape
/// and branch targets. The remaining tiers include unreachable words and
/// loops, and do not validate operands, entry ownership or CPU state.
#[must_use]
pub fn classify(entry: u32, words: &[u32]) -> Option<Vocabulary> {
    if entry & 3 != 0 || !(1..=4096).contains(&words.len()) {
        return None;
    }
    entry.checked_add(words.len() as u32 * 4)?;
    if let Ok(four) = words.try_into()
        && let Ok(region) = Region::decode(entry, four)
        && matches!(region.second(), Second::AddImmediate(_))
    {
        return Some(Vocabulary::Direct);
    }
    words.iter().copied().map(family).max()
}

// Selected opcodes from the pinned Dolphin PowerPC/PPCTables.cpp.
// Match each subtable at its own width. In particular, floating-point
// A-form instructions use the upper five bits of SUBOP10 for an operand.
fn family(word: u32) -> Vocabulary {
    let xo = (word >> 1) & 1023;
    match word >> 26 {
        14 | 15 | 24..=27 => Vocabulary::Immediate,
        16 if Condition::decode(word).is_ok() => Vocabulary::Immediate,
        18 if word & 3 == 0 => Vocabulary::Immediate,
        19 if word == 0x4e80_0020 => Vocabulary::Return,
        // The reserved bit and L following BF must both be zero.
        10 | 11 if word & 0x0060_0000 == 0 => Vocabulary::Compare,
        32 | 34 | 36 | 38 | 40 | 42 | 44 => Vocabulary::Memory,
        16 | 18 => Vocabulary::Control,
        19 if xo == 16 => Vocabulary::Control, // bclr
        19 if xo == 528 && word & (4 << 21) != 0 => Vocabulary::Control, // bcctr cannot decrement CTR
        19 if matches!(xo, 0 | 33 | 129 | 193 | 225 | 257 | 289 | 417 | 449) && word & 1 == 0 => {
            Vocabulary::Integer // mcrf and CR logic
        }
        7 | 8 | 12 | 13 | 20 | 21 | 23 | 28 | 29 | 33 | 35 | 37 | 39 | 41 | 43 | 45..=47 => {
            Vocabulary::Integer
        }
        31 => extended(word, xo),
        48..=55 => Vocabulary::Floating,
        59 if matches!(xo & 31, 18 | 20 | 21 | 24 | 25 | 28..=31) => Vocabulary::Floating,
        63 if matches!(xo, 0 | 12 | 14 | 15 | 32 | 40 | 72 | 136 | 264)
            || matches!(xo & 31, 18 | 20 | 21 | 23 | 25 | 26 | 28..=31) =>
        {
            Vocabulary::Floating
        }
        56 | 57 | 60 | 61 => Vocabulary::Paired,
        4 if matches!(
            xo,
            0 | 32 | 40 | 64 | 72 | 96 | 136 | 264 | 528 | 560 | 592 | 624
        ) || matches!(xo & 31, 10..=15 | 18 | 20 | 21 | 23..=26 | 28..=31)
            || matches!(xo & 63, 6 | 7 | 38 | 39) =>
        {
            Vocabulary::Paired
        }
        _ => Vocabulary::Other,
    }
}

fn extended(word: u32, xo: u32) -> Vocabulary {
    match xo {
        0 | 32 if word & 0x0060_0001 == 0 => Vocabulary::Compare,
        // mfspr and mtspr encode the low five bits of SPR first. Allow
        // only LR (8) and CTR (9), with the reserved low bit clear.
        339 | 467 if matches!(word & 0x001f_f801, 0x0008_0000 | 0x0009_0000) => Vocabulary::Control,
        // XO-form add, subtract, negate, multiply and divide with either OE.
        _ if matches!(
            xo & 511,
            8 | 10 | 40 | 104 | 136 | 138 | 200 | 202 | 232 | 234 | 235 | 266 | 459 | 491
        ) =>
        {
            Vocabulary::Integer
        }
        // Multiply high, logical operations, shifts and sign extensions.
        11 | 24 | 26 | 28 | 60 | 75 | 124 | 284 | 316 | 412 | 444 | 476 | 536 | 792 | 824 | 922
        | 954 => Vocabulary::Integer,
        19 | 144 if word & 1 == 0 => Vocabulary::Integer, // mfcr, mtcrf
        // Indexed and byte-reversed accesses. Exclude reservations and strings.
        23 | 55 | 87 | 119 | 151 | 183 | 215 | 247 | 279 | 311 | 343 | 375 | 407 | 439 | 534
        | 662 | 790 | 918
            if word & 1 == 0 =>
        {
            Vocabulary::Integer
        }
        535 | 567 | 599 | 631 | 663 | 695 | 727 | 759 | 983 if word & 1 == 0 => {
            Vocabulary::Floating
        }
        _ => Vocabulary::Other,
    }
}
