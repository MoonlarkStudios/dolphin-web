// SPDX-License-Identifier: GPL-2.0-or-later
//! Bind expression candidates to a single validated Dolphin source range.

use powerpc_ir::{IntegerBlock, IntegerExit};

use super::{
    AnalysisRequest, BLOCK_HEADER, DIRECT, END_BLOCK, HEADER, OP_WORDS, operation, source_hash,
};

mod batch;
mod loads;

const MAX_SOURCE: usize = 256;
// ANA1 reserves all bits after rfi and direct-candidate respectively.
// Even the blocks left to Dolphin must use the expected packet format.
const GUARD_MASK: u32 = (1 << 7) - 1;
const OP_MASK: u32 = (1 << 12) - 1;

/// Exit and timing facts read from the original Wasm by the region scanner.
/// The host owns the byte interval, relocation table and entry claims.
#[derive(Clone, Copy, Debug)]
pub struct ExpressionSlot {
    /// Block position in discovery order.
    pub index: usize,
    /// PC selected by the original dispatcher.
    pub start: u32,
    /// Number of cycles the unchanged suffix will charge.
    pub cycles: u32,
    /// Destination of the taken branch.
    pub taken: u32,
    /// Alternative PC, or `None` for an unconditional jump.
    pub fallthrough: Option<u32>,
}

impl AnalysisRequest {
    /// Maximum size of a complete, independently copied guest range.
    pub const MAX_SOURCE_WORDS: usize = MAX_SOURCE;
    /// Maximum number of entries in the original dispatcher.
    pub const MAX_SLOTS: usize = 64;
    /// Limit this synchronous probe to 256 operations across at most 64 blocks.
    pub const MAX_PACKET_WORDS: usize =
        HEADER + Self::MAX_SLOTS * BLOCK_HEADER + MAX_SOURCE * OP_WORDS;
    /// Bound each replacement independently of the aggregate buffer.
    pub const MAX_EXPRESSION_BYTES: usize = 4096;

    /// Emit an expression for a validated interval in the original body.
    ///
    /// The host must verify all live source words and the original fragment's
    /// identity before calling. On refusal discard scratch and retain C++.
    pub fn compile_expression(
        &self,
        packet: &[u32],
        slot: ExpressionSlot,
        scratch: &mut [u8],
    ) -> Option<usize> {
        let prepared = self.prepare(packet, None)?;
        let block = prepared.decode(slot)?;
        wasm_emitter::emit_expression(&block, scratch)
    }

    fn prepare<'a>(&self, packet: &'a [u32], snapshot: Option<&[u32]>) -> Option<Prepared<'a>> {
        if !self.optimize || packet.len() > Self::MAX_PACKET_WORDS {
            return None;
        }
        let (count, mut remaining) = self.blocks(packet)?;
        // Count every recorded operation, including each copy of a suffix.
        if remaining.len() > count * BLOCK_HEADER + MAX_SOURCE * OP_WORDS {
            return None;
        }
        let mut source = Source::new(self.entry);
        let mut blocks = [Block::default(); Self::MAX_SLOTS];
        for (index, block) in blocks[..count].iter_mut().enumerate() {
            let (header, rest) = remaining.split_first_chunk::<BLOCK_HEADER>()?;
            let [pc, resume, cycles, guards, length] = *header;
            if (index == 0 && pc != self.entry)
                || guards & !GUARD_MASK != 0
                || !(1..=MAX_SOURCE as u32).contains(&length)
            {
                return None;
            }
            let (ops, rest) = rest.split_at_checked(length as usize * OP_WORDS)?;
            remaining = rest;
            let first = source.insert(pc, ops, snapshot.is_some())?;
            *block = Block {
                pc,
                resume,
                cycles,
                guards,
                first,
                ops,
            };
        }
        if !remaining.is_empty() || source.bound_hash(snapshot)? != self.hash {
            return None;
        }
        Some(Prepared {
            source,
            blocks,
            count,
        })
    }
}

// Keep only the numeric metadata and borrowed op records in discovery
// order. Each block indexes its own part of the one verified source.
#[derive(Clone, Copy, Default)]
struct Block<'a> {
    pc: u32,
    resume: u32,
    cycles: u32,
    guards: u32,
    first: usize,
    ops: &'a [u32],
}

struct Prepared<'a> {
    source: Source,
    blocks: [Block<'a>; AnalysisRequest::MAX_SLOTS],
    count: usize,
}

impl Prepared<'_> {
    fn decode(&self, slot: ExpressionSlot) -> Option<IntegerBlock> {
        let block = self.blocks[..self.count].get(slot.index)?;
        let length = block.ops.len() / OP_WORDS;
        if block.pc != slot.start
            || block.guards != 0
            || block.cycles != slot.cycles
            || block.resume != block.pc.checked_add(4 * length as u32)?
        {
            return None;
        }
        let words = &self.source.words[block.first..block.first + length];
        slot.decode(words, block.ops)
    }
}

impl ExpressionSlot {
    fn decode(self, words: &[u32], ops: &[u32]) -> Option<IntegerBlock> {
        let block = IntegerBlock::decode(self.start, words)?;
        let (target, next) = match block.exit() {
            IntegerExit::Jump(pc) => (pc, None),
            IntegerExit::Conditional {
                taken, fallthrough, ..
            } => (taken, Some(fallthrough)),
        };
        if block.cycles() != self.cycles || target != self.taken || next != self.fallthrough {
            return None;
        }
        for (i, raw) in ops.chunks_exact(OP_WORDS).enumerate() {
            let last = i + 1 == words.len();
            let flags = if last { DIRECT | END_BLOCK } else { DIRECT };
            let op = operation(raw, self.start + 4 * i as u32, flags)?;
            let expected = if last { target } else { u32::MAX };
            // Check architectural CR inputs and outputs against the decoded
            // instruction. The upper 16 bits are analyst liveness hints.
            let cr = if last {
                match block.exit() {
                    IntegerExit::Conditional { condition, .. } => {
                        1 << (condition.mask.leading_zeros() / 4)
                    }
                    IntegerExit::Jump(_) => 0,
                }
            } else if i == block.operations().len() {
                1 << (8 + block.comparison()?.field)
            } else {
                0
            };
            if op.target != expected || raw[11] & 0xffff != cr {
                return None;
            }
        }
        Some(block)
    }
}

// The analyzer can discover the taken target before the fallthrough.
// Retain only recorded operations. A snapshot may fill gaps for hashing
// but can never add instructions or blocks to the decoder's input.
struct Source {
    entry: u32,
    words: [u32; MAX_SOURCE],
    starts: [bool; MAX_SOURCE],
    // Exclusive source index of the owning block's end, zero if unseen.
    ends: [u16; MAX_SOURCE],
    length: usize,
}

impl Source {
    fn new(entry: u32) -> Self {
        Self {
            entry,
            words: [0; MAX_SOURCE],
            starts: [false; MAX_SOURCE],
            ends: [0; MAX_SOURCE],
            length: 0,
        }
    }

    fn insert(&mut self, start: u32, ops: &[u32], allow_suffix: bool) -> Option<usize> {
        if start & 3 != 0 {
            return None;
        }
        let first = (start.checked_sub(self.entry)? / 4) as usize;
        let end = first + ops.len() / OP_WORDS;
        let words = self.words.get_mut(first..end)?;
        self.entry.checked_add(4 * end as u32)?;
        if words.is_empty() || self.starts[first] {
            return None;
        }
        self.starts[first] = true;
        for (i, (word, op)) in words.iter_mut().zip(ops.chunks_exact(OP_WORDS)).enumerate() {
            if op[0] != start + 4 * i as u32 || op[3] & !OP_MASK != 0 {
                return None;
            }
            // Two distinct starts may reach the same suffix in either
            // discovery order. Share only words, never analyzer metadata.
            let previous = self.ends[first + i];
            if previous != 0 && (!allow_suffix || usize::from(previous) != end || *word != op[1]) {
                return None;
            }
            self.ends[first + i] = end as u16;
            *word = op[1];
        }
        self.length = self.length.max(end);
        Some(first)
    }

    fn bound_hash(&self, snapshot: Option<&[u32]>) -> Option<u64> {
        let Some(words) = snapshot else {
            return self.hash();
        };
        if !(1..=MAX_SOURCE).contains(&words.len()) || self.length > words.len() {
            return None;
        }
        self.entry.checked_add(4 * words.len() as u32)?;
        for (i, &word) in words[..self.length].iter().enumerate() {
            if self.ends[i] != 0 && self.words[i] != word {
                return None;
            }
        }
        Some(source_hash(words))
    }

    fn hash(&self) -> Option<u64> {
        (!self.ends[..self.length].contains(&0)).then(|| source_hash(&self.words[..self.length]))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(pc: u32, word: u32) -> [u32; OP_WORDS] {
        let mut op = [0; OP_WORDS];
        op[..2].copy_from_slice(&[pc, word]);
        op
    }

    #[test]
    fn requires_one_unambiguous_range_in_guest_order() {
        let mut source = Source::new(0x1000);
        assert!(source.insert(0x1000, &record(0x1000, 1), false).is_some());
        assert!(source.insert(0x1008, &record(0x1008, 3), false).is_some());
        assert!(source.hash().is_none());
        assert!(source.insert(0x1004, &record(0x1004, 2), false).is_some());
        assert_eq!(source.hash(), Some(source_hash(&[1, 2, 3])));
        for pc in [0xffc, 0x1004, 0x1008, 0x100d, 0x1400, 0xffff_fffc] {
            assert!(source.insert(pc, &record(pc, 4), false).is_none());
        }
        assert!(
            Source::new(0xffff_fffc)
                .insert(0xffff_fffc, &record(0xffff_fffc, 0), false)
                .is_none()
        );
    }

    #[test]
    fn uncovered_suffix_cannot_wrap_the_guest_range() {
        let mut source = Source::new(0xffff_fff8);
        source
            .insert(0xffff_fff8, &record(0xffff_fff8, 1), true)
            .unwrap();
        assert_eq!(source.bound_hash(Some(&[1])), Some(source_hash(&[1])));
        assert!(source.bound_hash(Some(&[1, 2])).is_none());
    }
}
