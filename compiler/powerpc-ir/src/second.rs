// SPDX-License-Identifier: GPL-2.0-or-later
use crate::{AddImmediate, DecodeError, LoadWord, Register};

/// The operation at the second entry, before the unconditional branch.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Second {
    /// Add a signed immediate to a register or literal zero.
    AddImmediate(AddImmediate),
    /// Load a word from guest memory.
    LoadWord(LoadWord),
}

impl Second {
    pub(crate) fn decode(word: u32) -> Result<Self, DecodeError> {
        match word >> 26 {
            32 => Ok(Self::LoadWord(LoadWord {
                destination: Register::target(word),
                source: Register::base(word),
                displacement: word as i16,
            })),
            _ => AddImmediate::decode(word).map(Self::AddImmediate),
        }
    }

    /// Input register, or `None` for literal zero.
    #[must_use]
    pub fn source(self) -> Option<Register> {
        match self {
            Self::AddImmediate(add) => add.source,
            Self::LoadWord(load) => load.source,
        }
    }

    /// Register written when the operation completes.
    #[must_use]
    pub fn destination(self) -> Register {
        match self {
            Self::AddImmediate(add) => add.destination,
            Self::LoadWord(load) => load.destination,
        }
    }

    /// Signed addend for `addi` or signed byte offset for `lwz`.
    #[must_use]
    pub fn displacement(self) -> i16 {
        match self {
            Self::AddImmediate(add) => add.immediate,
            Self::LoadWord(load) => load.displacement,
        }
    }
}
