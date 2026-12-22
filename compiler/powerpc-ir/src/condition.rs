// SPDX-License-Identifier: GPL-2.0-or-later
use crate::DecodeError;

/// The condition register bit and polarity that select the taken exit.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Condition {
    /// Single bit in the packed condition register. PowerPC numbers from the MSB.
    pub mask: u32,
    /// True for a branch on a set bit and false for a branch on a clear bit.
    pub set: bool,
}

impl Condition {
    pub(crate) fn decode(word: u32) -> Result<Self, DecodeError> {
        // Only relative bc without link, count-register effects or hint bits.
        if word >> 26 != 16 || word & 3 != 0 {
            return Err(DecodeError::UnsupportedInstruction);
        }
        let set = match (word >> 21) & 31 {
            4 => false,
            12 => true,
            _ => return Err(DecodeError::UnsupportedInstruction),
        };
        let bit = (word >> 16) & 31;
        Ok(Self {
            mask: 1 << (31 - bit),
            set,
        })
    }
}
