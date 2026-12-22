// SPDX-License-Identifier: GPL-2.0-or-later
//! Locate replaceable integer expressions in unassembled Dolphin fragments.

use crate::decode::{Instructions, Op, instructions};
use crate::dispatch::Dispatch;
use crate::paths::{self, Tail};

mod condition;
#[cfg(feature = "research")]
mod deferred;
mod edges;

#[cfg(feature = "research")]
pub(crate) use deferred::{first_overwrite, fused_store};
pub use edges::expression_edges;

#[cfg(test)]
#[path = "expression_tests.rs"]
mod tests;

const GPR: u32 = 20;
const ROW: usize = 6;

enum Shape {
    FloatingPoint,
    Opaque,
    OtherStatic,
    Integer(Expression),
}

#[derive(Clone, Copy)]
struct Expression {
    tail: Tail,
    live: u32,
    dirty: u32,
    comparison: bool,
}

struct Site {
    pc: u32,
    offset: u32,
    shape: Shape,
}

/// Write one row per dispatch entry and return the number of rows.
///
/// A row is `[pc, start, charge, cycles, taken, fallthrough]`. Byte offsets
/// delimit `code[start..charge]`, including the NPC update and GPR flush
/// but excluding the budget charge. An unconditional branch has no second
/// arm (`u32::MAX`). Opaque entries have five zeros after their PC.
///
/// This checks the emitted template. The caller must
/// verify the analysis, source words, ownership, layout, branch targets,
/// cycles and absence of overlapping relocations before replacing a slot.
/// Returns `None` for unrecognized framing or insufficient output space.
pub fn expression_slots(code: &[u8], out: &mut [u32]) -> Option<usize> {
    visit(code, |i, site| {
        let row = out.get_mut(i * ROW..(i + 1) * ROW)?;
        row.copy_from_slice(&[site.pc, 0, 0, 0, 0, 0]);
        if let Shape::Integer(Expression { tail, .. }) = site.shape {
            row[1..].copy_from_slice(&[
                site.offset,
                tail.charge as u32,
                tail.cycles,
                tail.first.pc,
                tail.second.map_or(u32::MAX, |arm| arm.pc),
            ]);
        }
        Some(())
    })
}

/// Count entries to each template before requiring the original PowerPC
/// words, claim ownership and relocations. This is an upper bound on
/// eligible visits within recognized frames, independent of CPU time.
/// Bins 8 and 9 record a final comparison followed by an unconditional
/// jump or a conditional branch, respectively, regardless of block size.
pub fn expression_census(code: &[u8], out: &mut [u32]) -> Option<usize> {
    let first = instructions(code)?.next()?.ok()?.start;
    out.get_mut(..2)?.copy_from_slice(&[first as u32, 0]);
    let blocks = visit(code, |i, site| {
        let bin = match site.shape {
            Shape::FloatingPoint => 1,
            Shape::Opaque => 2,
            Shape::OtherStatic => 3,
            Shape::Integer(expr) => {
                let base = if expr.comparison {
                    8
                } else {
                    4 + 2 * u32::from(expr.tail.cycles > 4)
                };
                base + u32::from(expr.tail.second.is_some())
            }
        };
        let offset = 2 * (i + 1);
        out.get_mut(offset..offset + 2)?
            .copy_from_slice(&[site.offset, bin]);
        Some(())
    })?;
    Some(1 + blocks)
}

fn visit(code: &[u8], mut record: impl FnMut(usize, Site) -> Option<()>) -> Option<usize> {
    let head = Dispatch::parse(code)?;
    let blocks = paths::analyze(code, &head)?;
    let mut ops = instructions(code)?;
    for (i, &block) in blocks[..head.len()].iter().enumerate() {
        let pc = head.entries()[i];
        let shape = match block.tail {
            _ if head.requires_fp(i) => Shape::FloatingPoint,
            None => Shape::Opaque,
            Some(tail) if !(2..=64).contains(&tail.cycles) => Shape::OtherStatic,
            Some(tail) => {
                // A local mismatch cannot consume instructions from the
                // following block in the outer iterator.
                while ops.next()?.ok()?.end < block.start {}
                let reader = Reader {
                    code,
                    ops: ops.clone(),
                    at: block.start,
                };
                reader.matches(pc, tail).unwrap_or(Shape::OtherStatic)
            }
        };
        record(
            i,
            Site {
                pc,
                offset: block.start as u32,
                shape,
            },
        )?;
    }
    Some(head.len())
}

struct Reader<'a> {
    code: &'a [u8],
    ops: Instructions<'a>,
    at: usize,
}

impl Reader<'_> {
    fn matches(mut self, pc: u32, tail: Tail) -> Option<Shape> {
        let mut loaded = 0;
        while self.starts(&[0x20, 0, 0x28]) {
            self.exact(&[0x20, 0])?;
            let offset = self.memory(0x28)?;
            let bit = self.register(0x21)?;
            if bit <= loaded || offset != GPR + 4 * bit.trailing_zeros() {
                return None;
            }
            loaded |= bit;
        }

        let mut live = 0;
        let mut dirty = 0;
        let mut comparison = None;
        for index in 1..tail.cycles {
            if index + 1 == tail.cycles && self.starts_comparison() {
                let test = self.comparison()?;
                live |= test.inputs() & !dirty;
                comparison = Some(test);
                break;
            }
            // Read both operands before publishing an aliased destination.
            live |= self.expression()? & !dirty;
            dirty |= self.register(0x21)?;
            self.exact(&[0x1a])?; // drop the unused state pointer
        }
        if loaded != (live | dirty) {
            return None;
        }

        let next = pc.checked_add(tail.cycles * 4)?;
        let delta = tail.first.pc.wrapping_sub(next - 4) as i32;
        if let Some(second) = tail.second {
            if second.pc != next || i16::try_from(delta).is_err() {
                return None;
            }
            self.condition(comparison.as_ref())?;
        } else if !(-(1 << 25)..(1 << 25)).contains(&delta) {
            return None;
        }
        if self.at != tail.first.at {
            return None;
        }

        // paths::analyze already verified the four instructions of each
        // NPC assignment, the optional else and end, and ordered stores.
        let arm_ops = if tail.second.is_some() { 10 } else { 4 };
        for _ in 0..arm_ops {
            self.next()?;
        }
        let mut remaining = dirty;
        while remaining != 0 {
            self.exact(&[0x20, 0])?;
            let bit = self.register(0x20)?;
            if bit & remaining == 0 || self.memory(0x36)? != GPR + 4 * bit.trailing_zeros() {
                return None;
            }
            remaining ^= bit;
        }
        if self.at != tail.charge {
            return None;
        }
        Some(Shape::Integer(Expression {
            tail,
            live,
            dirty,
            comparison: comparison.is_some(),
        }))
    }

    // Return the input register mask and leave the destination set/drop
    // for the caller. Only the register forms use scratch local 3.
    fn expression(&mut self) -> Option<u32> {
        if self.starts(&[0x20, 0]) {
            self.exact(&[0x20, 0])?;
            // The mask is 0 for a literal and 1 for a read of register r0.
            let source = if self.starts(&[0x41, 0]) {
                self.exact(&[0x41, 0])?;
                0 // addi/addis with RA=0 use literal zero
            } else {
                self.register(0x20)?
            };
            let value = self.constant()?;
            let shifted = value & 0xffff == 0;
            return match self.next()?.opcode {
                0x6a if source != 1 && (shifted || i16::try_from(value as i32).is_ok()) => {
                    Some(source)
                }
                0x72 | 0x73 if source != 0 && (shifted || value <= 0xffff) => Some(source),
                _ => None,
            };
        }

        let mut reads = self.register(0x20)?;
        if self.starts(&[0x41]) {
            // rlwinm has one nonempty, possibly wrapping run of set bits.
            if self.constant()? >= 32 {
                return None;
            }
            self.exact(&[0x77])?;
            let mask = self.constant()?;
            if mask == 0 || (mask ^ mask.rotate_left(1)).count_ones() > 2 {
                return None;
            }
            self.exact(&[0x71])?;
        } else {
            reads |= self.register(0x20)?;
            if !matches!(self.next()?.opcode, 0x6a | 0x6b | 0x72 | 0x73) {
                return None;
            }
        }
        self.exact(&[0x21, 3, 0x20, 0, 0x20, 3])?;
        Some(reads)
    }

    fn starts(&self, bytes: &[u8]) -> bool {
        self.code[self.at..].starts_with(bytes)
    }

    fn next(&mut self) -> Option<Op> {
        let op = self.ops.next()?.ok()?;
        self.at = op.end;
        Some(op)
    }

    fn exact(&mut self, bytes: &[u8]) -> Option<()> {
        if !self.starts(bytes) {
            return None;
        }
        let end = self.at + bytes.len();
        while self.at < end {
            self.next()?;
        }
        (self.at == end).then_some(())
    }

    fn register(&mut self, opcode: u8) -> Option<u32> {
        let op = self.next()?;
        if op.opcode != opcode || op.end != op.start + 2 || !(8..40).contains(&op.argument) {
            return None;
        }
        Some(1 << (op.argument - 8))
    }

    fn constant(&mut self) -> Option<u32> {
        let op = self.next()?;
        let n = op.argument;
        (op.opcode == 0x41 && op.end - op.start == 1 + signed_width(n)).then_some(n)
    }

    fn memory(&mut self, opcode: u8) -> Option<u32> {
        let op = self.next()?;
        let offset = op.argument;
        (op.opcode == opcode
            && self.code[op.start + 1] == 2
            && offset & 3 == 0
            && op.end - op.start == 3 + usize::from(offset >= 128))
        .then_some(offset)
    }
}

fn signed_width(value: u32) -> usize {
    let bits = 33 - value.leading_zeros().max(value.leading_ones());
    bits.div_ceil(7) as usize
}
