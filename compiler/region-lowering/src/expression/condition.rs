// SPDX-License-Identifier: GPL-2.0-or-later
//! Recognize Dolphin's integer comparison and the CR test that may use it.

use super::{Reader, signed_width};

const CR: u32 = 672;

// EmitLazyCrFieldTail clears SO in the difference and sets bit 63 for
// equality. No other memory access or scratch local is permitted here.
const FIELD_TAIL: &[u8] = &[
    0x7d, // i64.sub
    0x42, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x77, // ~(1 << 59)
    0x83, 0x22, 4, 0x20, 4, 0x50, 0xad, 0x42, 63, 0x86, 0x84,
];

enum Right {
    Register(u32),
    Immediate(u32),
}

pub(super) struct Comparison {
    left: u32,
    right: Right,
    signed: bool,
    pub(super) offset: u32,
}

impl Comparison {
    pub(super) fn inputs(&self) -> u32 {
        match self.right {
            Right::Register(bit) => self.left | bit,
            Right::Immediate(_) => self.left,
        }
    }
}

impl Reader<'_> {
    pub(super) fn starts_comparison(&self) -> bool {
        matches!(
            self.code[self.at..],
            [0x20, 0, 0x20, 8..=39, 0xac | 0xad, ..]
        )
    }

    pub(super) fn comparison(&mut self) -> Option<Comparison> {
        self.exact(&[0x20, 0])?;
        let left = self.register(0x20)?;
        let extend = self.next()?.opcode;
        let signed = match extend {
            0xac => true,
            0xad => false,
            _ => return None,
        };
        let right = if self.starts(&[0x20]) {
            let bit = self.register(0x20)?;
            self.exact(&[extend])?;
            Right::Register(bit)
        } else {
            Right::Immediate(self.immediate(signed)?)
        };
        self.exact(FIELD_TAIL)?;
        let store = self.next()?;
        let offset = store.argument;
        if store.opcode != 0x37
            || store.end - store.start != 4
            || self.code[store.start + 1] != 3
            || !(CR..CR + 64).contains(&offset)
            || !offset.is_multiple_of(8)
        {
            return None;
        }
        Some(Comparison {
            left,
            right,
            signed,
            offset,
        })
    }

    // The instruction decoder checked the i64.const boundaries. Recover
    // only canonical signed LEBs for the 16-bit immediate of cmpi/cmpli.
    fn immediate(&mut self, signed: bool) -> Option<u32> {
        let op = self.next()?;
        if op.opcode != 0x42 || op.end - op.start > 4 {
            return None;
        }
        let bytes = &self.code[op.start + 1..op.end];
        let mut value = if bytes.last()? & 0x40 != 0 {
            u32::MAX
        } else {
            0
        };
        for &byte in bytes.iter().rev() {
            value = (value << 7) | u32::from(byte & 0x7f);
        }
        let fits = if signed {
            i16::try_from(value as i32).is_ok()
        } else {
            u16::try_from(value).is_ok()
        };
        (fits && bytes.len() == signed_width(value)).then_some(value)
    }

    // EmitConditionalBranch with no CTR test, one CR bit, and no link.
    pub(super) fn condition(&mut self, comparison: Option<&Comparison>) -> Option<()> {
        self.exact(&[0x41, 1])?;
        if self.starts(&[0x20, 0]) {
            self.stored_bit(comparison)?;
        } else {
            self.fused_bit(comparison?)?;
        }
        self.branch_polarity()
    }

    #[cfg(feature = "research")]
    pub(super) fn fused_condition(&mut self, test: &Comparison) -> Option<()> {
        self.exact(&[0x41, 1])?;
        self.fused_bit(test)?;
        self.branch_polarity()
    }

    fn branch_polarity(&mut self) -> Option<()> {
        if self.constant()? > 1 {
            return None;
        }
        self.exact(&[0x46, 0x71, 4, 0x40])
    }

    // LT, GT and EQ of the just-written field reuse both original operands.
    fn fused_bit(&mut self, test: &Comparison) -> Option<()> {
        if self.register(0x20)? != test.left {
            return None;
        }
        match test.right {
            Right::Register(bit) if self.register(0x20)? != bit => return None,
            Right::Immediate(value) if self.constant()? != value => return None,
            _ => {}
        }
        match self.next()?.opcode {
            0x46 => Some(()),
            0x48 | 0x4a if test.signed => Some(()),
            0x49 | 0x4b if !test.signed => Some(()),
            _ => None,
        }
    }

    fn stored_bit(&mut self, comparison: Option<&Comparison>) -> Option<()> {
        self.exact(&[0x20, 0])?;
        let offset = self.memory(0x28)?;
        if !(CR..CR + 64).contains(&offset) {
            return None;
        }
        // SO always uses memory. A different field may supply any bit.
        if comparison.is_some_and(|test| test.offset == (offset & !7)) && !self.starts(&[0x41, 27])
        {
            return None;
        }
        if offset.is_multiple_of(8) {
            self.exact(&[0x45])?; // EQ
        } else if self.starts(&[0x41, 30]) || self.starts(&[0x41, 27]) {
            self.constant()?; // LT or SO
            self.exact(&[0x76, 0x41, 1, 0x71])?;
        } else {
            // GT: the signed 64-bit field is positive.
            if self.constant()? != 1 << 31 {
                return None;
            }
            self.exact(&[0x71, 0x45, 0x20, 0])?;
            if self.memory(0x28)? != offset {
                return None;
            }
            self.exact(&[0x20, 0])?;
            if self.memory(0x28)? != offset - 4 {
                return None;
            }
            self.exact(&[0x72, 0x41, 0, 0x47, 0x71])?;
        }
        Some(())
    }
}
