// SPDX-License-Identifier: GPL-2.0-or-later
//! Bind Dolphin's final analyzed operations to a private compilation.
//! The full fragment and individual expressions use separate contracts.

use powerpc_ir::{Region, Second};

use crate::fragment;

mod expression;
pub use expression::ExpressionSlot;

#[cfg(test)]
#[path = "analysis_tests.rs"]
mod tests;

const TAG: u32 = u32::from_le_bytes(*b"ANA1");
const HEADER: usize = 8;
const BLOCK_HEADER: usize = 5;
const OP_WORDS: usize = 12;
const BLOCK_WORDS: usize = BLOCK_HEADER + 2 * OP_WORDS;
const DIRECT: u32 = 1 << 11;
const END_BLOCK: u32 = 1 << 1;
const LIVE_HINTS: u32 = (1 << 6) | (1 << 8); // wantsCA and wantsFPRF

/// Session values supplied independently of the copied analysis packet.
/// The host must also check the claimed entries, heap bases, state offsets
/// and current source words before asking the compiler to encode a body.
pub struct AnalysisRequest {
    /// Entry of the original primary fragment.
    pub entry: u32,
    /// Pinned continuation compiler with RFI guards and 32-byte gather writes.
    pub version: u32,
    /// Full mode mask including the floating-point configuration.
    pub mask: u32,
    /// Layout hash of this session.
    pub layout: u32,
    /// Nonzero hash of a single contiguous planned range.
    pub hash: u64,
    /// Enable the optimized fragment plan. Expressions require this plan.
    pub optimize: bool,
}

impl AnalysisRequest {
    /// Exact size accepted by the first consumer, in 32-bit words.
    pub const WORDS: usize = HEADER + 2 * BLOCK_WORDS;

    /// Emit the ordinary fragment packet or refuse without publication.
    /// Discard scratch on refusal. The opcode decoder owns the register
    /// operands and branch targets, independently of the analyzer's hints.
    pub fn compile<'a>(&self, packet: &[u32], scratch: &'a mut [u8]) -> Option<&'a [u8]> {
        if packet.len() != Self::WORDS {
            return None;
        }
        let (2, blocks) = self.blocks(packet)? else {
            return None;
        };
        let (first, second) = blocks.split_at(BLOCK_WORDS);
        let [a, bc] = block(first, self.entry)?;
        let [b, jump] = block(second, self.entry.checked_add(8)?)?;
        let words = [a.word, bc.word, b.word, jump.word];
        if source_hash(&words) != self.hash {
            return None;
        }
        let region = Region::decode(self.entry, words).ok()?;
        if !matches!(region.second(), Second::AddImmediate(_))
            || region.taken().get() != bc.target
            || region.exit().get() != jump.target
        {
            return None;
        }
        fragment::encode(region, self.layout, self.optimize, scratch)
    }

    fn blocks<'a>(&self, packet: &'a [u32]) -> Option<(usize, &'a [u32])> {
        if self.version != 0x72c0_0025
            || !matches!(
                (self.mask, self.layout),
                (0x4827_0000, 0x225b_3795) | (0xc827_0000, 0x9ad4_b883)
            )
            || self.hash == 0
        {
            return None;
        }
        let (header, blocks) = packet.split_at_checked(HEADER)?;
        let count = header[7];
        if header[..7]
            != [
                TAG,
                u32::try_from(packet.len()).ok()?,
                self.entry,
                self.mask,
                self.layout,
                self.hash as u32,
                (self.hash >> 32) as u32,
            ]
            || !(1..=Self::MAX_SLOTS as u32).contains(&count)
        {
            return None;
        }
        Some((count as usize, blocks))
    }
}

// Match Dolphin's range check on a single contiguous source, in guest
// byte order. The host separately compares the exact instruction values.
fn source_hash(words: &[u32]) -> u64 {
    #[cfg(test)]
    tests::HASH_CALLS.set(tests::HASH_CALLS.get() + 1);

    words
        .iter()
        .copied()
        .flat_map(u32::to_be_bytes)
        .fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
            (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
        })
}

struct Operation {
    word: u32,
    target: u32,
}

// Both blocks must consist of exactly one add and one branch. Reject
// skipped operations, additional mode checks, helpers and cycle drift.
fn block(words: &[u32], start: u32) -> Option<[Operation; 2]> {
    let (header, ops) = words.split_at_checked(BLOCK_HEADER)?;
    let (add, branch) = ops.split_at_checked(OP_WORDS)?;
    if header != [start, start.checked_add(8)?, 2, 0, 2] {
        return None;
    }
    let add = operation(add, start, DIRECT)?;
    let branch = operation(branch, start + 4, DIRECT | END_BLOCK)?;
    (add.target == u32::MAX).then_some([add, branch])
}

fn operation(words: &[u32], pc: u32, flags: u32) -> Option<Operation> {
    let &[address, word, 1, properties, target, _, _, _, _, 0, 0, _] = words else {
        return None;
    };
    (address == pc && properties & !LIVE_HINTS == flags).then_some(Operation { word, target })
}
