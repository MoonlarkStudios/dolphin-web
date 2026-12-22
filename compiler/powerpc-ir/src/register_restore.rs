// SPDX-License-Identifier: GPL-2.0-or-later
//! Decode individual operations for a straight-line register restore.

use crate::Register;

#[cfg(test)]
#[path = "register_restore_tests.rs"]
mod tests;

/// Architectural state that may receive a word during a register restore.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RestoreTarget {
    /// Selected condition register fields. Bit seven selects CR0.
    Cr(u8),
    /// Link register, including its low two bits.
    Lr,
    /// Count register.
    Ctr,
    /// Graphics quantization register, indexed from zero through seven.
    Gqr(u8),
}

impl RestoreTarget {
    fn decode(word: u32) -> Option<Self> {
        // mtcrf permits only RS and CRM to vary. In particular, reject
        // the reserved bits on either side of the eight-bit field mask.
        if word & 0xfc10_0fff == 0x7c00_0120 {
            return Some(Self::Cr((word >> 12) as u8));
        }
        // mtspr encodes the two halves of the SPR number in reverse order.
        if word & 0xfc00_07ff != 0x7c00_03a6 {
            return None;
        }
        let spr = ((word >> 16) & 31) | (((word >> 11) & 31) << 5);
        match spr {
            8 => Some(Self::Lr),
            9 => Some(Self::Ctr),
            912..=919 => Some(Self::Gqr((spr - 912) as u8)),
            _ => None,
        }
    }
}

/// A non-updating word load or a restricted move from a GPR into CPU state.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RestoreOp {
    /// Load one or more big-endian words in increasing register order.
    Load {
        /// First register to write, including r0.
        destination: Register,
        /// Nonzero input address register.
        base: Register,
        /// Signed byte displacement of the first word.
        displacement: i16,
        /// For `lmw`, continue through r31 inclusive.
        multiple: bool,
    },
    /// Copy a word from a GPR. Writing a GQR requires supervisor mode.
    Write {
        /// Source register, including r0.
        source: Register,
        /// Destination and any field selection.
        target: RestoreTarget,
    },
}

impl RestoreOp {
    /// Decode a numeric instruction, leaving alias and privilege checks
    /// to the planner and the execution guard respectively.
    #[must_use]
    pub fn decode(word: u32) -> Option<Self> {
        match word >> 26 {
            32 | 46 => Some(Self::Load {
                destination: Register::target(word),
                base: Register::base(word)?,
                displacement: word as i16,
                multiple: word >> 26 == 46,
            }),
            31 => Some(Self::Write {
                source: Register::target(word),
                target: RestoreTarget::decode(word)?,
            }),
            _ => None,
        }
    }

    /// Pinned Dolphin analyzer charge, including the fixed cost of `lmw`.
    #[must_use]
    pub fn cycles(self) -> u32 {
        match self {
            Self::Load { multiple: true, .. } => 11,
            Self::Load { .. }
            | Self::Write {
                target: RestoreTarget::Cr(_),
                ..
            } => 1,
            Self::Write { .. } => 2,
        }
    }
}
