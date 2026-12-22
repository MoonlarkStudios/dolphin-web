// SPDX-License-Identifier: GPL-2.0-or-later
//! A bounded indirect call, two-entry leaf and straight-line continuation.
//!
//! Only the entry block has pending stores. Both leaf load addresses and
//! the continuation load address must be available before committing them.

use crate::{AddImmediate, LoadWord, Register, Second, WordReturn};

#[cfg(test)]
#[path = "call_region_tests.rs"]
mod tests;

const MAX_PREFIX: usize = 15;
const TAIL_WORDS: usize = 4 + 6; // continuation and leaf

/// A non-recording instruction before the indirect call.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CallOp {
    /// A word load that may supply a later effective address.
    Load(LoadWord),
    /// A word store, optionally updating its address register.
    Store {
        /// Register read before any base update.
        source: Register,
        /// Base register, or literal zero for an ordinary store.
        base: Option<Register>,
        /// Signed byte displacement.
        displacement: i16,
        /// Write the effective address back to the base.
        update: bool,
    },
    /// Copy the incoming LR to a general-purpose register.
    ReadLink(Register),
    /// Replace CTR, including its low bits.
    WriteCount(Register),
    /// Bitwise OR, including register moves.
    Or {
        /// General-purpose input registers.
        operands: [Register; 2],
        /// Result register.
        destination: Register,
    },
}

impl CallOp {
    /// Decode one instruction without imposing an enclosing call shape.
    #[must_use]
    pub fn decode(word: u32) -> Option<Self> {
        let reg = Register::target(word);
        match word >> 26 {
            32 => Some(Self::Load(load(word)?)),
            36 | 37 => {
                let update = word >> 26 == 37;
                let base = Register::base(word);
                if update && base.is_none() {
                    return None;
                }
                Some(Self::Store {
                    source: reg,
                    base,
                    displacement: word as i16,
                    update,
                })
            }
            31 if word & !0x03e0_0000 == 0x7c08_02a6 => Some(Self::ReadLink(reg)),
            31 if word & !0x03e0_0000 == 0x7c09_03a6 => Some(Self::WriteCount(reg)),
            31 if word & 0xfc00_07ff == 0x7c00_0378 => Some(Self::Or {
                operands: [reg, Register::target(word << 10)],
                destination: Register::target(word << 5),
            }),
            _ => None,
        }
    }
}

fn load(word: u32) -> Option<LoadWord> {
    match Second::decode(word).ok()? {
        Second::LoadWord(load) => Some(load),
        _ => None,
    }
}

/// Restores the caller's state after the leaf returns.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Continuation {
    /// Load performed after all caller stores and leaf loads.
    pub load: LoadWord,
    /// Source register for mtlr.
    pub link: Register,
    /// Unconditional arithmetic before blr.
    pub add: AddImmediate,
    /// Whether addi precedes mtlr.
    pub add_first: bool,
}

impl Continuation {
    fn decode(words: &[u32], leaf: WordReturn) -> Option<Self> {
        let [word, a, b, 0x4e80_0020] = *words else {
            return None;
        };
        let load = load(word)?;
        let [first, second] = leaf.loads();
        for written in [
            first.destination,
            second.destination,
            leaf.add().destination,
        ] {
            if load.source == Some(written) {
                return None;
            }
        }
        let add_first = a >> 26 == 14;
        let (add, link) = if add_first { (a, b) } else { (b, a) };
        if link & !0x03e0_0000 != 0x7c08_03a6 {
            return None;
        }
        Some(Self {
            load,
            link: Register::target(link),
            add: AddImmediate::decode(add).ok()?,
            add_first,
        })
    }
}

/// A checked stack word whose address remains valid through the leaf.
/// This carries no information about the value in memory.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct CheckedRestore {
    /// Zero-based ordinal of the checked store.
    pub store: u8,
    /// Distance between stores if the first range check covers both.
    /// Zero keeps a separate check for each store.
    pub span: u16,
}

/// Checked instructions from two separately addressable functions.
/// The host verifies entry ownership, branch destinations and cycle metadata.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct CallRegion {
    prefix: [CallOp; MAX_PREFIX],
    length: usize,
    continuation: Continuation,
    leaf: WordReturn,
}

impl CallRegion {
    /// Largest accepted packet, including bctrl and all three later blocks.
    pub const MAX_WORDS: usize = MAX_PREFIX + 1 + TAIL_WORDS;

    /// Read the caller followed by the leaf. The split counts through bctrl.
    /// Exactly one mtctr and at most two pending stores are supported.
    #[must_use]
    pub fn decode(words: &[u32], split: usize) -> Option<Self> {
        let length = split.checked_sub(1)?;
        if length > MAX_PREFIX || words.len() != split + TAIL_WORDS || words[length] != 0x4e80_0421
        {
            return None;
        }
        let leaf = WordReturn::decode(&words[split + 4..])?;
        let continuation = Continuation::decode(&words[split..split + 4], leaf)?;
        let mut prefix = [CallOp::ReadLink(Register::target(0)); MAX_PREFIX];
        let mut stores = 0;
        let mut writes = 0;
        for (op, &word) in prefix[..length].iter_mut().zip(words) {
            *op = CallOp::decode(word)?;
            match op {
                CallOp::Store { .. } => stores += 1,
                CallOp::WriteCount(_) => writes += 1,
                _ => {}
            }
        }
        (writes == 1 && stores <= 2).then_some(Self {
            prefix,
            length,
            continuation,
            leaf,
        })
    }

    /// All instructions before bctrl in guest order.
    #[must_use]
    pub fn prefix(&self) -> &[CallOp] {
        &self.prefix[..self.length]
    }

    /// Prove the continuation can use the last checked store address.
    ///
    /// Return its zero-based store ordinal and an optional byte span (zero
    /// for separate checks). A positive span means the first store updates
    /// the base and the second addresses a higher word relative to that
    /// unchanged result. There are at most two stores in a decoded prefix.
    /// This proves addresses only. Memory must still be read after both
    /// writes, and the leaf can read the same words.
    #[must_use]
    pub fn checked_restore(&self) -> Option<CheckedRestore> {
        let load = self.continuation.load;
        // Continuation::decode already excludes every leaf write to base.
        let base = load.source?;
        let mut checked = None;
        let mut updated = false;
        let mut pending = 0;
        for &op in self.prefix() {
            match op {
                CallOp::Store {
                    base: source,
                    displacement,
                    update,
                    ..
                } => {
                    // stwu leaves its effective address in the base register.
                    let offset = if update { 0 } else { displacement };
                    let same = source == Some(base) && load.displacement == offset;
                    let span = if updated && !update && offset > 0 && offset % 4 == 0 {
                        offset as u16
                    } else {
                        0
                    };
                    checked = same.then_some(CheckedRestore {
                        store: pending,
                        span,
                    });
                    updated = update && source == Some(base);
                    pending += 1;
                }
                CallOp::Load(LoadWord { destination, .. })
                | CallOp::ReadLink(destination)
                | CallOp::Or { destination, .. } => {
                    if destination == base {
                        updated = false;
                        checked = None;
                    }
                }
                CallOp::WriteCount(_) => {}
            }
        }
        checked
    }

    /// Two-block indirect target.
    #[must_use]
    pub fn leaf(&self) -> WordReturn {
        self.leaf
    }

    /// Executed after either leaf return.
    #[must_use]
    pub fn continuation(&self) -> Continuation {
        self.continuation
    }
}
