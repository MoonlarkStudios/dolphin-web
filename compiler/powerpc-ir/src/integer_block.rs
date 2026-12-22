// SPDX-License-Identifier: GPL-2.0-or-later
//! Integer assignments, an optional comparison and a branch in a Dolphin region.

use crate::{Condition, Register};

#[cfg(test)]
#[path = "integer_block_tests.rs"]
mod tests;

/// An input to a 32-bit integer operation.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Operand {
    /// Read the register's current value, including register zero.
    Register(Register),
    /// An immediate with sign extension and any implicit shift applied.
    Constant(u32),
}

/// Computation on the left and right inputs, in evaluation order.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum IntegerKind {
    /// Wrapping addition.
    Add,
    /// Wrapping left minus right. PowerPC `subf` reverses RA and RB.
    Subtract,
    /// Bitwise inclusive OR.
    Or,
    /// Bitwise exclusive OR.
    Xor,
    /// Rotate left by the right operand, then retain the selected bits.
    RotateMask {
        /// Full 32-bit mask, including ranges that wrap across bit zero.
        mask: u32,
    },
}

/// A single GPR assignment. Read both inputs before replacing the destination.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct IntegerOp {
    /// Register receiving the result.
    pub destination: Register,
    /// First input.
    pub left: Operand,
    /// Second input, always a constant in 0..32 for rotation.
    pub right: Operand,
    /// Operation to apply.
    pub kind: IntegerKind,
}

/// A 32-bit comparison that updates one condition register field.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct IntegerCompare {
    /// Destination CR field, numbered 0 through 7.
    pub field: u8,
    /// Compare signed values for `cmpi` or `cmp`, unsigned values otherwise.
    pub signed: bool,
    /// First operand. RA always names a register, including r0.
    pub left: Register,
    /// Register or extended 16-bit immediate.
    pub right: Operand,
}

/// How a completed block selects the next instruction address.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum IntegerExit {
    /// Unconditional relative branch resolved to a guest PC.
    Jump(u32),
    /// Branch on a single CR bit without touching LR or CTR.
    Conditional {
        /// Bit and polarity for taking the branch.
        condition: Condition,
        /// Guest PC if the condition holds.
        taken: u32,
        /// Guest PC immediately after the branch.
        fallthrough: u32,
    },
}

const MAX_OPERATIONS: usize = 63;

/// GPR assignments and an optional comparison followed by a direct branch.
/// At least one instruction precedes the branch. XER, LR and CTR are preserved.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct IntegerBlock {
    start: u32,
    operations: [IntegerOp; MAX_OPERATIONS],
    count: usize,
    comparison: Option<IntegerCompare>,
    exit: IntegerExit,
}

impl IntegerBlock {
    /// Maximum number of instructions, including the final branch.
    pub const MAX_WORDS: usize = MAX_OPERATIONS + 1;

    /// Decode a contiguous sequence of numeric PowerPC instruction words.
    ///
    /// Refuses unsupported instructions, invalid lengths, unaligned starts,
    /// and wrapping ranges or targets. Backedges and internal targets are
    /// allowed. The caller checks the surrounding fragment's entry map.
    #[must_use]
    pub fn decode(start: u32, words: &[u32]) -> Option<Self> {
        if start & 3 != 0 || !(2..=Self::MAX_WORDS).contains(&words.len()) {
            return None;
        }
        let (&branch, body) = words.split_last()?;
        let pc = start.checked_add(4 * body.len() as u32)?;
        let fallthrough = pc.checked_add(4)?;
        let exit = match branch >> 26 {
            18 if branch & 3 == 0 => {
                let displacement = ((branch << 6) as i32) >> 6;
                IntegerExit::Jump(pc.checked_add_signed(displacement)?)
            }
            16 => IntegerExit::Conditional {
                condition: Condition::decode(branch).ok()?,
                taken: pc.checked_add_signed(i32::from(branch as i16))?,
                fallthrough,
            },
            _ => return None,
        };
        let (&last, prefix) = body.split_last()?;
        let comparison = comparison(last);
        let assignments = if comparison.is_some() { prefix } else { body };
        // Only the initialized prefix of assignments is exposed, which can
        // be empty for a block consisting of just a compare and a branch.
        let mut operations = [IntegerOp {
            destination: Register::target(0),
            left: Operand::Constant(0),
            right: Operand::Constant(0),
            kind: IntegerKind::Add,
        }; MAX_OPERATIONS];
        for (slot, &word) in operations.iter_mut().zip(assignments) {
            *slot = IntegerOp::decode(word)?;
        }
        Some(Self {
            start,
            operations,
            count: assignments.len(),
            comparison,
            exit,
        })
    }

    /// Address of the first assignment.
    #[must_use]
    pub fn start(&self) -> u32 {
        self.start
    }

    /// GPR assignments in guest execution order, before any comparison.
    #[must_use]
    pub fn operations(&self) -> &[IntegerOp] {
        &self.operations[..self.count]
    }

    /// Comparison immediately before the branch, if present.
    #[must_use]
    pub fn comparison(&self) -> Option<IntegerCompare> {
        self.comparison
    }

    /// Resolved next-PC selection.
    #[must_use]
    pub fn exit(&self) -> IntegerExit {
        self.exit
    }

    /// All accepted instructions cost one cycle in Dolphin's PPCTables.cpp.
    #[must_use]
    pub fn cycles(&self) -> u32 {
        self.count as u32 + u32::from(self.comparison.is_some()) + 1
    }
}

fn comparison(word: u32) -> Option<IntegerCompare> {
    // The reserved bit and L following BF must both be clear. Matching
    // all eleven low bits for register forms also rejects a set Rc bit.
    if word & 0x0060_0000 != 0 {
        return None;
    }
    let (signed, right) = match (word >> 26, word & 0x7ff) {
        (10, _) => (false, Operand::Constant(word & 0xffff)),
        (11, _) => (true, Operand::Constant(i32::from(word as i16) as u32)),
        (31, 0) => (true, Operand::Register(Register::target(word << 10))),
        (31, 64) => (false, Operand::Register(Register::target(word << 10))),
        _ => return None,
    };
    Some(IntegerCompare {
        field: ((word >> 23) & 7) as u8,
        signed,
        left: Register::target(word << 5),
        right,
    })
}

impl IntegerOp {
    /// Decode a single assignment with no side effects outside its destination GPR.
    #[must_use]
    pub fn decode(word: u32) -> Option<IntegerOp> {
        use IntegerKind::{Add, Or, RotateMask, Subtract, Xor};
        use Operand::{Constant, Register as Reg};

        // Align each five-bit field with RT/RS for the register constructor.
        let rt_rs = Register::target(word);
        let ra = Register::target(word << 5);
        let rb = Register::target(word << 10);
        let opcode = word >> 26;
        let (kind, destination, left, right) = match opcode {
            14 | 15 => {
                let base = Register::base(word).map_or(Constant(0), Reg);
                let value = if opcode == 14 {
                    i32::from(word as i16) as u32
                } else {
                    word << 16
                };
                (Add, rt_rs, base, Constant(value))
            }
            24..=27 => {
                let kind = if opcode < 26 { Or } else { Xor };
                let value = if opcode & 1 == 0 {
                    word & 0xffff
                } else {
                    word << 16
                };
                (kind, ra, Reg(rt_rs), Constant(value))
            }
            21 if word & 1 == 0 => {
                let mask = rotation_mask((word >> 6) & 31, (word >> 1) & 31);
                (
                    RotateMask { mask },
                    ra,
                    Reg(rt_rs),
                    Constant((word >> 11) & 31),
                )
            }
            // Include OE in the ten-bit comparison and require Rc clear.
            31 if word & 1 == 0 => match (word >> 1) & 1023 {
                266 => (Add, rt_rs, Reg(ra), Reg(rb)),
                40 => (Subtract, rt_rs, Reg(rb), Reg(ra)),
                444 => (Or, ra, Reg(rt_rs), Reg(rb)),
                316 => (Xor, ra, Reg(rt_rs), Reg(rb)),
                _ => return None,
            },
            _ => return None,
        };
        Some(IntegerOp {
            destination,
            left,
            right,
            kind,
        })
    }
}

// PowerPC numbers bits from the most significant end. Both ends are inclusive.
fn rotation_mask(begin: u32, end: u32) -> u32 {
    let from = u32::MAX >> begin;
    let through = u32::MAX << (31 - end);
    if begin <= end {
        from & through
    } else {
        from | through
    }
}
