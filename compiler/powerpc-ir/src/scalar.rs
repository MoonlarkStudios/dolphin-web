// SPDX-License-Identifier: GPL-2.0-or-later
//! Decode scalar single-precision operands without inferring their values,
//! floating-point modes, or exception behavior.

use crate::Register;

#[cfg(test)]
#[path = "scalar_tests.rs"]
mod tests;

/// Non-recording single-precision arithmetic in primary opcode 59.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ScalarKind {
    /// `fadds`
    Add,
    /// `fsubs`
    Subtract,
    /// `fmuls`
    Multiply,
    /// `fmsubs`
    MultiplySubtract,
    /// `fmadds`
    MultiplyAdd,
    /// `fnmsubs`
    NegativeMultiplySubtract,
    /// `fnmadds`
    NegativeMultiplyAdd,
}

/// A single scalar operation. FPR indices range from 0 through 31.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ScalarOp {
    /// Load a single with `lfs`.
    Load {
        /// Destination FPR.
        target: u8,
        /// Nonzero address register.
        base: Register,
        /// Signed byte displacement.
        displacement: i16,
    },
    /// Store a single with `stfs`.
    Store {
        /// Source FPR.
        source: u8,
        /// Nonzero address register.
        base: Register,
        /// Signed byte displacement.
        displacement: i16,
    },
    /// A-form instruction with operands in encoded field order.
    Arithmetic {
        /// Destination FPR, possibly also an input.
        target: u8,
        /// Arithmetic operation.
        kind: ScalarKind,
        /// First operand or first factor.
        a: u8,
        /// Second operand or fused addend, absent for `fmuls`.
        b: Option<u8>,
        /// Second factor, absent for `fadds` and `fsubs`.
        c: Option<u8>,
    },
}

impl ScalarOp {
    /// Decode one numeric word. Refuse update and literal-base accesses,
    /// recording forms and nonzero reserved fields.
    #[must_use]
    pub fn decode(word: u32) -> Option<Self> {
        let target = ((word >> 21) & 31) as u8;
        match word >> 26 {
            48 => Some(Self::Load {
                target,
                base: Register::base(word)?,
                displacement: word as i16,
            }),
            52 => Some(Self::Store {
                source: target,
                base: Register::base(word)?,
                displacement: word as i16,
            }),
            59 if word & 1 == 0 => {
                let a = ((word >> 16) & 31) as u8;
                let b = ((word >> 11) & 31) as u8;
                let c = ((word >> 6) & 31) as u8;
                // An encoded zero in an active field names f0. Only the
                // instruction form tells us which field is unused.
                let (kind, b, c) = match (word >> 1) & 31 {
                    20 if c == 0 => (ScalarKind::Subtract, Some(b), None),
                    21 if c == 0 => (ScalarKind::Add, Some(b), None),
                    25 if b == 0 => (ScalarKind::Multiply, None, Some(c)),
                    28 => (ScalarKind::MultiplySubtract, Some(b), Some(c)),
                    29 => (ScalarKind::MultiplyAdd, Some(b), Some(c)),
                    30 => (ScalarKind::NegativeMultiplySubtract, Some(b), Some(c)),
                    31 => (ScalarKind::NegativeMultiplyAdd, Some(b), Some(c)),
                    _ => return None,
                };
                Some(Self::Arithmetic {
                    target,
                    kind,
                    a,
                    b,
                    c,
                })
            }
            _ => None,
        }
    }

    /// FPRs read before the destination is written. Aliases share a bit.
    #[must_use]
    pub fn inputs(self) -> u32 {
        let bit = |index: u8| 1u32 << index;
        match self {
            Self::Load { .. } => 0,
            Self::Store { source, .. } => bit(source),
            Self::Arithmetic { a, b, c, .. } => bit(a) | b.map_or(0, bit) | c.map_or(0, bit),
        }
    }

    /// FPR written by this operation, if any.
    #[must_use]
    pub fn output(self) -> Option<u8> {
        match self {
            Self::Load { target, .. } | Self::Arithmetic { target, .. } => Some(target),
            Self::Store { .. } => None,
        }
    }

    /// Whether the guest instruction is a fused multiply and add or subtract.
    #[must_use]
    pub fn is_fused(self) -> bool {
        matches!(
            self,
            Self::Arithmetic {
                kind: ScalarKind::MultiplySubtract
                    | ScalarKind::MultiplyAdd
                    | ScalarKind::NegativeMultiplySubtract
                    | ScalarKind::NegativeMultiplyAdd,
                ..
            }
        )
    }
}
