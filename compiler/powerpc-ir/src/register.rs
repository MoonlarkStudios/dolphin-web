// SPDX-License-Identifier: GPL-2.0-or-later

/// A general-purpose register, including register zero.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Register(u8);

impl Register {
    /// Index in the guest's 32-register file.
    #[must_use]
    pub fn index(self) -> u8 {
        self.0
    }

    pub(crate) fn target(word: u32) -> Self {
        Self(((word >> 21) & 31) as u8)
    }

    // For both addi and lwz, RA = 0 selects literal zero. RT = 0 writes r0.
    pub(crate) fn base(word: u32) -> Option<Self> {
        let index = ((word >> 16) & 31) as u8;
        (index != 0).then_some(Self(index))
    }
}
