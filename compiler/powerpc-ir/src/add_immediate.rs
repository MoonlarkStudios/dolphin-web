// SPDX-License-Identifier: GPL-2.0-or-later
use crate::{DecodeError, Register};

/// An `addi` instruction. The addition wraps at 32 bits.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct AddImmediate {
    /// Register to write, even when the destination is register zero.
    pub destination: Register,
    /// An encoded source of zero means the literal zero.
    pub source: Option<Register>,
    /// Signed displacement to add to the source value.
    pub immediate: i16,
}

impl AddImmediate {
    pub(crate) fn decode(word: u32) -> Result<Self, DecodeError> {
        if word >> 26 != 14 {
            return Err(DecodeError::UnsupportedInstruction);
        }
        Ok(Self {
            destination: Register::target(word),
            source: Register::base(word),
            immediate: word as i16,
        })
    }
}
