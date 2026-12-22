// SPDX-License-Identifier: GPL-2.0-or-later
//! Static exits in the pinned region frame. An exit describes only the
//! suffix reached after the original prefix and its helper checks run.
//! It does not prove the prefix free of side effects or early returns.

use crate::decode::{Instructions, Op, instructions};
use crate::dispatch::Dispatch;

// Every static arm recognized below ends its constant NPC assignment
// this way. The branch pass also uses it to rule out self-edges.
pub(crate) const SET_NPC: &[u8] = &[0x21, 57, 0x1a];

#[cfg(test)]
#[path = "path_tests.rs"]
mod tests;

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(crate) struct Block {
    /// Instructions after the dispatch label, excluding the closing end.
    pub(crate) start: usize,
    pub(crate) end: usize,
    pub(crate) tail: Option<Tail>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct Tail {
    pub(crate) first: Arm,
    pub(crate) second: Option<Arm>,
    pub(crate) cycles: u32,
    /// Start of the signed budget exit's br_if.
    pub(crate) budget: usize,
    /// Start of the return-flag reset and branch back to the head.
    pub(crate) resume: usize,
    /// Start of pc = npc, immediately before charging this block.
    pub(crate) charge: usize,
    /// Body indices tested after the budget check, including gated edges.
    pub(crate) direct: u64,
    /// Subset of direct edges that also require FP enabled.
    pub(crate) gated: u64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct Arm {
    pub(crate) pc: u32,
    /// Start of the state-pointer push in the NPC assignment.
    pub(crate) at: usize,
}

/// Decode every instruction, even in opaque bodies and the exit epilogues.
/// The caller must supply the dispatch map parsed from the same fragment
/// and check relocation sites before relying on a constant or moving code.
pub(crate) fn analyze(code: &[u8], head: &Dispatch) -> Option<[Block; 64]> {
    let mut blocks = [Block::default(); 64];
    let mut index = 0;
    let mut depth = 0;
    let mut opaque = false;
    let mut start = head.body_start();
    let mut ops = instructions(code)?;
    while let Some(item) = ops.next() {
        let op = item.ok()?;
        if matches!(op.opcode, 0x21 | 0x22) && op.argument == 0 {
            return None; // The frame depends on an invariant state pointer.
        }
        if op.start < start || index == head.len() {
            continue;
        }
        let block = &mut blocks[index];
        if !opaque && block.tail.is_none() {
            let bytes = &code[op.start..];
            if depth == 0
                && (bytes.starts_with(&[0x20, 0, 0x41])
                    || bytes.starts_with(&[4, 0x40, 0x20, 0, 0x41]))
            {
                block.tail = Reader {
                    code,
                    ops: ops.clone(),
                    at: op.end,
                }
                .tail(op, index, head);
            }
            // A previous frame transition or transfer can make a later
            // apparent exit ambiguous. Helpers may reload downcount and
            // return on a nested halt path before this block completes.
            opaque = match op.opcode {
                0x21 | 0x22 => {
                    matches!(op.argument, 56 | 57 | 63 | 64)
                        || (op.opcode == 0x22 && op.argument == 58)
                }
                0x0c | 0x0d => op.end != op.start + 2 || usize::from(code[op.start + 1]) >= depth,
                0x00 | 0x0e | 0x12 => true,
                0x0f => depth == 0,
                _ => false,
            };
        }
        match op.opcode {
            2..=4 => depth += 1,
            0x0b if depth == 0 => {
                block.start = start;
                block.end = op.start;
                index += 1;
                start = op.end;
                opaque = false;
            }
            0x0b => depth -= 1,
            _ => {}
        }
    }
    (index == head.len()).then_some(blocks)
}

struct Reader<'a> {
    code: &'a [u8],
    ops: Instructions<'a>,
    at: usize,
}

impl Reader<'_> {
    fn take(&mut self) -> Option<Op> {
        let op = self.ops.next()?.ok()?;
        self.at = op.end;
        Some(op)
    }

    fn starts(&self, bytes: &[u8]) -> bool {
        self.code[self.at..].starts_with(bytes)
    }

    fn exact(&mut self, bytes: &[u8]) -> Option<usize> {
        if !self.starts(bytes) {
            return None;
        }
        let start = self.at;
        let end = start + bytes.len();
        while self.at < end {
            self.take()?;
        }
        (self.at == end).then_some(start)
    }

    fn constant(&mut self) -> Option<u32> {
        let op = self.take()?;
        // Canonical signed LEB needs one sign bit in addition to the
        // significant bits. A padded immediate may be a relocation.
        let n = op.argument;
        let bits = 33 - n.leading_zeros().max(n.leading_ones());
        (op.opcode == 0x41 && op.end - op.start == 1 + bits.div_ceil(7) as usize).then_some(n)
    }

    fn arm(&mut self, at: usize) -> Option<Arm> {
        let pc = self.constant()?;
        self.exact(SET_NPC)?;
        (pc & 3 == 0).then_some(Arm { pc, at })
    }

    fn flushes(&mut self) -> Option<()> {
        // The sticky dirty mask is visited once in increasing GPR order.
        let mut minimum = 8;
        while self.starts(&[0x20, 0]) {
            self.exact(&[0x20, 0])?;
            let source = self.take()?;
            let local = source.argument;
            if source.opcode != 0x20
                || source.end - source.start != 2
                || !(minimum..40).contains(&local)
            {
                return None;
            }
            let offset = 20 + 4 * (local - 8);
            let store = self.take()?;
            if store.opcode != 0x36
                || self.code[store.start + 1] != 2
                || store.argument != offset
                || store.end - store.start != 3 + usize::from(offset >= 128)
            {
                return None;
            }
            minimum = local + 1;
        }
        Some(())
    }

    fn tail(mut self, start: Op, index: usize, head: &Dispatch) -> Option<Tail> {
        // A straight prefix sets NPC after flushing. A branch sets it
        // before flushing. In both cases preserve every original store.
        let (first, second) = if start.opcode == 4 {
            let at = self.exact(&[0x20, 0])?;
            let first = self.arm(at)?;
            self.exact(&[5])?;
            let at = self.exact(&[0x20, 0])?;
            let second = self.arm(at)?;
            self.exact(&[0x0b])?;
            (first, Some(second))
        } else {
            (self.arm(start.start)?, None)
        };
        self.flushes()?;
        let loop_depth = (head.len() - index) as u8;
        let charge = self.exact(&[0x20, 57, 0x21, 56, 0x20, 58])?;
        let cycles = self.constant()?;
        if cycles as i32 <= 0 {
            return None;
        }
        self.exact(&[0x6b, 0x22, 58, 0x41, 0, 0x4c])?;
        let budget = self.exact(&[0x0d, loop_depth + 1])?;
        let mut direct = 0;
        let mut gated = 0;
        while self.starts(&[0x20, 56]) {
            self.exact(&[0x20, 56])?;
            let pc = self.constant()?;
            if pc != first.pc && second.is_none_or(|arm| pc != arm.pc) {
                return None;
            }
            let target = head.index(pc)?;
            let label = target.checked_sub(index + 1)?;
            let bit = 1u64 << target;
            if direct & bit != 0 {
                return None;
            }
            direct |= bit;
            self.exact(&[0x46])?;
            if self.starts(&[0x20, 64]) {
                self.exact(&[0x20, 64, 0x45, 0x71])?;
                gated |= bit;
            }
            self.exact(&[0x0d, label as u8])?;
        }
        let resume = self.exact(&[0x41, 0, 0x21, 63, 0x0c, loop_depth, 0x0b])?;
        Some(Tail {
            first,
            second,
            cycles,
            budget,
            resume,
            charge,
            direct,
            gated,
        })
    }
}
