// SPDX-License-Identifier: GPL-2.0-or-later
//! A load-and-compare block returning through LR or reaching an add and return.

use crate::{AddImmediate, LoadWord, Register, Second};

#[cfg(test)]
#[path = "word_return_tests.rs"]
mod tests;

/// Two independent word addresses, an unsigned comparison and two returns.
/// Neither branch modifies LR or CTR. The add is a separate guest entry.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct WordReturn {
    loads: [LoadWord; 2],
    operands: [Register; 2],
    field: u8,
    return_on_equal: bool,
    add: AddImmediate,
}

impl WordReturn {
    /// Decode exactly `lwz; lwz; cmplw; beqlr/bnelr; addi; blr`.
    /// Require both effective addresses to be available at block entry.
    /// Comparison operands name registers after both loads, including r0.
    #[must_use]
    pub fn decode(words: &[u32]) -> Option<Self> {
        let [first, second, cmp, branch, add, 0x4e80_0020] = *words else {
            return None;
        };
        let Second::LoadWord(first) = Second::decode(first).ok()? else {
            return None;
        };
        let Second::LoadWord(second) = Second::decode(second).ok()? else {
            return None;
        };
        // Check the reserved bit, L and Rc as well as the cmpl opcode.
        if second.source == Some(first.destination) || cmp & 0xfc60_07ff != 0x7c00_0040 {
            return None;
        }
        let field = ((cmp >> 23) & 7) as u8;
        let eq = (4 * u32::from(field) + 2) << 16;
        let return_on_equal = match branch ^ eq {
            0x4c80_0020 => false, // bclr BO=4
            0x4d80_0020 => true,  // bclr BO=12
            _ => return None,
        };
        Some(Self {
            loads: [first, second],
            operands: [Register::target(cmp << 5), Register::target(cmp << 10)],
            field,
            return_on_equal,
            add: AddImmediate::decode(add).ok()?,
        })
    }

    /// The two loads in execution order. Their destinations can alias.
    #[must_use]
    pub fn loads(&self) -> [LoadWord; 2] {
        self.loads
    }

    /// Left and right unsigned operands of the comparison.
    #[must_use]
    pub fn operands(&self) -> [Register; 2] {
        self.operands
    }

    /// Condition register field written by cmplw and tested by bclr.
    #[must_use]
    pub fn field(&self) -> u8 {
        self.field
    }

    /// Whether the first block returns on equality or on inequality.
    #[must_use]
    pub fn return_on_equal(&self) -> bool {
        self.return_on_equal
    }

    /// The second entry's only instruction before its unconditional return.
    #[must_use]
    pub fn add(&self) -> AddImmediate {
        self.add
    }
}
