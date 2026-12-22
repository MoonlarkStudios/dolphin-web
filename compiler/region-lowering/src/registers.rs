// SPDX-License-Identifier: GPL-2.0-or-later
//! Prove local overwrites in the emitted instructions, after Dolphin has
//! selected the actual helper paths, exits and register cache.
use crate::decode::Op;
use crate::edits::Edits;
use crate::lower::Summary;

// The pinned PowerPCState starts its GPR file at byte 20. Local 0 is
// the state pointer. Cached guest register r uses Wasm local 8 + r.
const GPR_BASE: u32 = 20;
const FIRST: u32 = 8;
const COUNT: usize = 32;
const GET: u8 = 0x20;
const SET: u8 = 0x21;
const TEE: u8 = 0x22;
const LOAD: u8 = 0x28;
const CONST: u8 = 0x41;
const ADD: u8 = 0x6a;
const DROP: u8 = 0x1a;

fn register(index: u32) -> Option<usize> {
    index
        .checked_sub(FIRST)
        .filter(|&n| n < COUNT as u32)
        .map(|n| n as usize)
}

#[derive(Clone, Copy, Default)]
struct Read {
    start: usize,
    end: usize,
    depth: usize,
}

#[derive(Default)]
pub(crate) struct Registers {
    // Only set bits name live reads. A branch can invalidate all of
    // them at once, without clearing the backing records.
    pending: u32,
    reads: [Read; COUNT],
    depth: usize,
    // Both patterns need at most five predecessors. Use a power-of-two
    // ring so that ordinary instructions only write one slot.
    previous: [Option<Op>; 8],
    cursor: usize,
}

impl Registers {
    #[cfg_attr(target_arch = "wasm32", inline(always))]
    pub(crate) fn visit(
        &mut self,
        op: Op,
        edits: &mut Edits<'_>,
        summary: &mut Summary,
    ) -> Option<()> {
        match op.opcode {
            // Never assume state is still accessible after reassigning the pointer.
            SET | TEE if op.argument == 0 => return None,
            GET => {
                if let Some(r) = register(op.argument) {
                    self.pending &= !(1 << r);
                }
            }
            SET | TEE => {
                if let Some(r) = register(op.argument) {
                    self.assign(r, op, edits, summary);
                }
            }
            DROP => {
                if self.fold_add(op, edits) {
                    summary.folded_adds += 1;
                }
            }
            // Only an overwrite at the same nesting depth can prove a
            // read dead. A use in either arm cancels the proof. Forget
            // candidates created inside an arm before its sibling or join.
            0x02..=0x04 => self.depth += 1, // block, loop, if
            0x05 | 0x0b => {
                let mut mask = self.pending;
                while mask != 0 {
                    let r = mask.trailing_zeros() as usize;
                    if self.reads[r].depth >= self.depth {
                        self.pending &= !(1 << r);
                    }
                    mask &= mask - 1;
                }
                if op.opcode == 0x0b {
                    self.depth = self.depth.saturating_sub(1);
                }
            }
            // A branch may bypass an overwrite or feed a loop. Calls can
            // inspect guest memory, but cannot inspect a caller's locals.
            0x00 | 0x0c..=0x0f | 0x12 => self.pending = 0,
            _ => {}
        }
        self.previous[self.cursor] = Some(op);
        self.cursor = (self.cursor + 1) % self.previous.len();
        Some(())
    }

    fn prior(&self, distance: usize) -> Option<Op> {
        self.previous[self.cursor.wrapping_sub(distance) % self.previous.len()]
    }

    fn assign(&mut self, r: usize, op: Op, edits: &mut Edits<'_>, summary: &mut Summary) {
        if self.pending & (1 << r) != 0 && self.reads[r].depth == self.depth {
            let read = self.reads[r];
            edits.remove(read.start..read.end);
            self.pending &= !(1 << r);
            summary.removed_loads += 1;
        }
        // A tee also pushes its value, so its own load is never removable.
        if op.opcode == SET
            && let (Some(base), Some(load)) = (self.prior(2), self.prior(1))
            && base.opcode == GET
            && base.argument == 0
            && load.opcode == LOAD
            && load.argument == GPR_BASE + 4 * r as u32
        {
            self.reads[r] = Read {
                start: base.start,
                end: op.end,
                depth: self.depth,
            };
            self.pending |= 1 << r;
        }
    }

    // Dolphin's generic store prefix pushes the state pointer. When the
    // destination is cached the suffix sets a local and drops the pointer.
    // Retain just the arithmetic. A zero operand is an identity for i32.add.
    fn fold_add(&self, drop: Op, edits: &mut Edits<'_>) -> bool {
        let [Some(base), Some(left), Some(right), Some(add), Some(set)] =
            [5, 4, 3, 2, 1].map(|i| self.prior(i))
        else {
            return false;
        };
        if base.opcode != GET
            || base.argument != 0
            || !(left.opcode == CONST || (left.opcode == GET && register(left.argument).is_some()))
            || right.opcode != CONST
            || add.opcode != ADD
            || set.opcode != SET
            || register(set.argument).is_none()
        {
            return false;
        }
        edits.remove(base.start..base.end);
        edits.remove(drop.start..drop.end);
        if right.argument == 0 {
            edits.remove(right.start..add.end);
        } else if left.opcode == CONST && left.argument == 0 {
            edits.remove(left.start..left.end);
            edits.remove(add.start..add.end);
        }
        true
    }
}
