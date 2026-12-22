// SPDX-License-Identifier: GPL-2.0-or-later
//! Decode individual operations for a straight-line register save.

use crate::{AddImmediate, Register};

#[cfg(test)]
#[path = "save_op_tests.rs"]
mod tests;

/// Architectural state that a register save may read into a GPR.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SaveSource {
    /// All eight condition register fields, packed in PowerPC order.
    Cr,
    /// Machine state register. The fast path must require supervisor mode.
    Msr,
    /// Link register, including the low two bits.
    Lr,
    /// Count register.
    Ctr,
    /// Integer exception register, including carry and string control.
    Xer,
    /// Graphics quantization register, indexed from zero through seven.
    Gqr(u8),
}

impl SaveSource {
    fn decode(word: u32) -> Option<Self> {
        // mfcr and mfmsr reserve both operand fields. Only RT varies.
        match word & !0x03e0_0000 {
            0x7c00_0026 => return Some(Self::Cr),
            0x7c00_00a6 => return Some(Self::Msr),
            _ => {}
        }
        // mfspr has the two halves of the SPR number in reverse order.
        if word & 0xfc00_07ff != 0x7c00_02a6 {
            return None;
        }
        let spr = ((word >> 16) & 31) | (((word >> 11) & 31) << 5);
        match spr {
            1 => Some(Self::Xer),
            8 => Some(Self::Lr),
            9 => Some(Self::Ctr),
            912..=919 => Some(Self::Gqr((spr - 912) as u8)),
            _ => None,
        }
    }
}

/// One non-recording instruction in a register save.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SaveOp {
    /// Store one or more big-endian words without updating the base.
    Store {
        /// First GPR to store, including r0.
        source: Register,
        /// Nonzero address register.
        base: Register,
        /// Signed byte displacement of the first word.
        displacement: i16,
        /// For `stmw`, store consecutive GPRs through r31 in order.
        multiple: bool,
    },
    /// Copy architectural state into a GPR.
    Read {
        /// Register to write, including r0.
        destination: Register,
        /// Value to read before overwriting the destination.
        source: SaveSource,
    },
    /// Wrapping addition with the usual RA=0 literal convention.
    AddImmediate(AddImmediate),
    /// Canonical unconditional `blr`, without link or CTR update.
    Return,
}

impl SaveOp {
    /// Decode one numeric instruction. The caller checks the return position,
    /// address stability, memory range and applicable privilege guards.
    #[must_use]
    pub fn decode(word: u32) -> Option<Self> {
        match word >> 26 {
            14 => Some(Self::AddImmediate(AddImmediate::decode(word).ok()?)),
            19 if word == 0x4e80_0020 => Some(Self::Return),
            31 => Some(Self::Read {
                destination: Register::target(word),
                source: SaveSource::decode(word)?,
            }),
            36 | 47 => Some(Self::Store {
                source: Register::target(word),
                base: Register::base(word)?,
                displacement: word as i16,
                multiple: word >> 26 == 47,
            }),
            _ => None,
        }
    }
}
