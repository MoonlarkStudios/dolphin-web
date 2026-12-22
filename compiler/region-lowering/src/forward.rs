// SPDX-License-Identifier: GPL-2.0-or-later
//! Prove which cached GPRs can bypass a successor's entry loads. Each
//! body starts with no assumptions about the path that dispatched to it.

use crate::decode::{Op, instructions};
use crate::dispatch::Dispatch;

#[cfg(test)]
#[path = "forward_tests.rs"]
mod tests;

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(crate) struct Block {
    /// First instruction after the body's dispatch label.
    pub(crate) start: usize,
    /// Canonical ascending reloads starting exactly at `start`.
    pub(crate) loaded: u32,
    /// Locals equal to their guest slots on every direct forward edge.
    pub(crate) available: u32,
    /// Equality at the end of the body. Use for a backedge only after
    /// independently verifying its control flow with a `paths::Tail`.
    pub(crate) on_resume: u32,
    /// Body indices reached by top-level br and br_if only.
    pub(crate) targets: u64,
}

/// Each canonical reload is seven bytes. Slots for r27 through r31
/// require a second byte for the memory offset.
pub(crate) fn load_bytes(mask: u32) -> usize {
    (7 * mask.count_ones() + (mask >> 27).count_ones()) as usize
}

impl Block {
    /// Copy the analyzed prologue from the original fragment. A direct
    /// entry at the separator can bypass the first group of loads. Both
    /// groups read independent nontrapping state slots in register order.
    pub(crate) fn prologue(
        &self,
        code: &[u8],
        skip: u32,
        separator: &[u8],
        out: &mut [u8],
    ) -> Option<usize> {
        if skip & !self.loaded != 0 {
            return None;
        }
        let len = load_bytes(self.loaded);
        let source = code.get(self.start..)?.get(..len)?;
        let out = out.get_mut(..len.checked_add(separator.len())?)?;
        let split = load_bytes(skip);
        let mut first = 0;
        let mut later = split + separator.len();
        out[split..later].copy_from_slice(separator);
        let mut read = 0;
        let mut remaining = self.loaded;
        while remaining != 0 {
            let bit = 1 << remaining.trailing_zeros();
            remaining &= remaining - 1;
            let dest = if skip & bit != 0 {
                &mut first
            } else {
                &mut later
            };
            let bytes = load_bytes(bit);
            out[*dest..*dest + bytes].copy_from_slice(&source[read..read + bytes]);
            *dest += bytes;
            read += bytes;
        }
        Some(out.len())
    }
}

/// `head` must describe the original, unmodified `code`. Nested branches
/// and table entries must continue to target the full entry prologue.
pub(crate) fn analyze(code: &[u8], head: &Dispatch) -> Option<[Block; 64]> {
    let mut blocks = [Block::default(); 64];
    let mut index = 0;
    let mut depth = 0;
    let mut facts = Facts::new(head.body_start());
    blocks[0].start = head.body_start();
    for op in instructions(code)? {
        let op = op.ok()?;
        if matches!(op.opcode, 0x21 | 0x22) && op.argument == 0 {
            return None; // state pointer reassigned
        }
        if op.start < head.body_start() || index == head.len() {
            continue;
        }
        let block = &mut blocks[index];
        match op.opcode {
            0x02..=0x04 => depth += 1,
            0x0b if depth == 0 => {
                block.on_resume = facts.equal;
                index += 1;
                if index < head.len() {
                    blocks[index].start = op.end;
                    facts = Facts::new(op.end);
                }
                continue;
            }
            0x0b => depth -= 1,
            0x0c | 0x0d if depth == 0 => {
                // Depth zero names the next body. After the last body
                // come $D, $L and $X, none of which can skip a reload.
                let [label] = code[op.start + 1..op.end] else {
                    return None;
                };
                let target = index + 1 + usize::from(label);
                if target < head.len() {
                    block.available = if block.targets == 0 {
                        facts.equal
                    } else {
                        block.available & facts.equal
                    };
                    block.targets |= 1 << target;
                }
            }
            _ => {}
        }
        facts.visit(code, block, op, depth == 0);
    }
    (index == head.len()).then_some(blocks)
}

struct Facts {
    equal: u32,
    prefix_end: usize,
    previous: [Option<Op>; 2],
}

impl Facts {
    fn new(start: usize) -> Self {
        Self {
            equal: 0,
            prefix_end: start,
            previous: [None; 2],
        }
    }

    // Inside a conditional, block or loop, effects can invalidate facts
    // but cannot establish new facts at the join. This also covers nested
    // branches that skip some or all of the following instructions.
    fn visit(&mut self, code: &[u8], block: &mut Block, op: Op, top: bool) {
        match op.opcode {
            0x21 | 0x22 if (8..40).contains(&op.argument) => {
                let bit = 1 << (op.argument - 8);
                self.equal &= !bit;
                if top && let Some((start, _)) = self.copy(code, op) {
                    self.equal |= bit;
                    // A new bit exceeds the entire earlier mask exactly
                    // when its register is above all previous registers.
                    if start == self.prefix_end && bit > block.loaded {
                        block.loaded |= bit;
                        self.prefix_end = op.end;
                    }
                }
            }
            0x36 => match self.copy(code, op) {
                Some((_, bit)) if top => self.equal |= bit,
                Some(_) => {} // a conditional flush preserves equality
                None => self.equal = 0,
            },
            // Calls may write arbitrary GPRs. Treat unfamiliar stores as
            // potentially aliasing every slot, including SIMD stores.
            0x10 | 0x12 | 0x37..=0x3e => self.equal = 0,
            0xfd if matches!(code[op.start + 1] & 0x7f, 0x0b | 0x5b) => self.equal = 0,
            _ => {}
        }
        self.previous = [self.previous[1], Some(op)];
    }

    // get 0, load slot(r), set local(r) or get 0, get local(r), store slot(r).
    // Require canonical instruction lengths so a prologue can be reconstructed
    // from its mask alone. The last five GPR offsets need a second ULEB byte.
    fn copy(&self, code: &[u8], last: Op) -> Option<(usize, u32)> {
        let [Some(base), Some(middle)] = self.previous else {
            return None;
        };
        let (local, memory) = match (middle.opcode, last.opcode) {
            (0x28, 0x21) => (last, middle),
            (0x20, 0x36) => (middle, last),
            _ => return None,
        };
        if base.opcode != 0x20 || base.argument != 0 || !(8..40).contains(&local.argument) {
            return None;
        }
        let r = local.argument - 8;
        let offset = 20 + 4 * r;
        (memory.argument == offset
            && code[memory.start + 1] == 2
            && last.end - base.start == 7 + usize::from(offset >= 128))
        .then_some((base.start, 1 << r))
    }
}
