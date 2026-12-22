// SPDX-License-Identifier: GPL-2.0-or-later
use crate::{AddImmediate, Condition, DecodeError, Second};

/// A word-aligned guest instruction address.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Address(u32);

impl Address {
    /// Guest byte address.
    #[must_use]
    pub fn get(self) -> u32 {
        self.0
    }
}

/// Two straight-line blocks. Only the first block branches conditionally.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Region {
    entry: Address,
    fallthrough: Address,
    first: AddImmediate,
    second: Second,
    condition: Condition,
    taken: Address,
    exit: Address,
}

impl Region {
    /// Decode `addi; bc; (addi | lwz); b` from four PowerPC instruction words.
    ///
    /// Both branches must be relative and leave the link register untouched.
    /// The conditional branch tests only a condition bit (BO 4 or 12).
    /// Both exits may lead to the same address.
    ///
    /// # Errors
    ///
    /// Rejects unsupported instructions, unaligned or wrapping code ranges,
    /// and branch targets that wrap or point back into either block.
    pub fn decode(pc: u32, words: [u32; 4]) -> Result<Self, DecodeError> {
        if pc & 3 != 0 {
            return Err(DecodeError::UnalignedEntry);
        }
        let end = pc.checked_add(16).ok_or(DecodeError::AddressOverflow)?;
        let [first, conditional, second, branch] = words;
        let first = AddImmediate::decode(first)?;
        let condition = Condition::decode(conditional)?;
        let second = Second::decode(second)?;
        if branch >> 26 != 18 || branch & 3 != 0 {
            return Err(DecodeError::UnsupportedInstruction);
        }

        // Each signed displacement includes its two low zero bits and is
        // relative to the branch instruction, not to the following word.
        let target = |base: u32, offset: i32| {
            let address = base
                .checked_add_signed(offset)
                .ok_or(DecodeError::AddressOverflow)?;
            if (pc..end).contains(&address) {
                return Err(DecodeError::InternalTarget);
            }
            Ok(Address(address))
        };
        let taken = target(pc + 4, i32::from(conditional as i16))?;
        let exit = target(pc + 12, ((branch << 6) as i32) >> 6)?;
        Ok(Self {
            entry: Address(pc),
            fallthrough: Address(pc + 8),
            first,
            second,
            condition,
            taken,
            exit,
        })
    }

    /// Start of the first block.
    #[must_use]
    pub fn entry(&self) -> Address {
        self.entry
    }

    /// Start of the second block, also valid for direct entry.
    #[must_use]
    pub fn fallthrough(&self) -> Address {
        self.fallthrough
    }

    /// Addition before the conditional branch.
    #[must_use]
    pub fn first(&self) -> AddImmediate {
        self.first
    }

    /// Operation at the start of the second block.
    #[must_use]
    pub fn second(&self) -> Second {
        self.second
    }

    /// Predicate for skipping the second block.
    #[must_use]
    pub fn condition(&self) -> Condition {
        self.condition
    }

    /// Destination when the conditional branch is taken.
    #[must_use]
    pub fn taken(&self) -> Address {
        self.taken
    }

    /// Destination after the second block executes.
    #[must_use]
    pub fn exit(&self) -> Address {
        self.exit
    }
}
