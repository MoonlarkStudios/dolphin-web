// SPDX-License-Identifier: GPL-2.0-or-later
//! Prove a contiguous group of cached word reads at a region block entry.

use crate::access::{Access, access};
use crate::decode::{Instructions, Op, instructions};
use crate::dispatch::Dispatch;
use crate::forward;

#[cfg(test)]
#[path = "load_group_tests.rs"]
mod tests;

const ROW: usize = 16;
const MAX_LOADS: usize = 4;
// local.get 0, i32.load offset=752 align=4, local.set 58.
const LOAD_DOWNCOUNT: &[u8] = &[0x20, 0, 0x28, 2, 0xf0, 5, 0x21, 58];

/// Write one 16-word row per original dispatch entry and return the row count.
///
/// A row holds PC, start and exclusive end byte offsets, count, four numeric
/// PowerPC words and four pairs of heap and helper immediate offsets. These
/// offsets are absolute in the original body. Unused fields are zero. A
/// block without an eligible prefix has only its PC.
///
/// Retain the prologue, FP guards and following instructions. The host must
/// check the reconstructed words against the live analysis and bind every
/// relocation, including the RAM constant and `read_u32` import. Discard
/// partial output on an invalid frame or insufficient space.
pub fn expression_loads(code: &[u8], out: &mut [u32]) -> Option<usize> {
    let head = Dispatch::parse(code)?;
    let blocks = forward::analyze(code, &head)?;
    let rows = out.get_mut(..head.len() * ROW)?;
    let mut ops = instructions(code)?;
    // Dispatch::parse proves the first set of 58 initializes the frame.
    // Pin its state offset before matching the helpers' save and reload.
    loop {
        let op = ops.next()?.ok()?;
        if op.opcode == 0x21 && op.argument == 58 {
            if !code[..op.end].ends_with(LOAD_DOWNCOUNT) {
                return None;
            }
            break;
        }
    }
    for (i, row) in rows.chunks_exact_mut(ROW).enumerate() {
        let block = blocks[i];
        row.fill(0);
        row[0] = head.entries()[i];
        let start = block.start + forward::load_bytes(block.loaded);
        let mut at = start;
        let mut base = None;
        for n in 0..MAX_LOADS {
            let first = next_at(&mut ops, at)?;
            let Some(word) = load(code, first, ops.clone(), block.loaded) else {
                break;
            };
            if base.is_some_and(|prior| prior != word.base) {
                break;
            }
            base = Some(word.base);
            at = word.end;
            row[3] += 1;
            row[4 + n] = (32 << 26)
                | ((word.register - 8) << 21)
                | ((word.base - 8) << 16)
                | (word.displacement as u32 & 0xffff);
            // if i32, i32.const, then the five-byte RAM immediate.
            row[8 + n * 2] = (word.guard + 3) as u32;
            row[9 + n * 2] = word.helper as u32;
        }
        if row[3] >= 2 {
            row[1] = start as u32;
            row[2] = at as u32;
        } else {
            row[3..].fill(0);
        }
    }
    Some(head.len())
}

// Advance in original body order. An access is balanced, so its end is
// always another instruction boundary in the same block, or its closing end.
fn next_at(ops: &mut Instructions<'_>, at: usize) -> Option<Op> {
    loop {
        let op = ops.next()?.ok()?;
        if op.start >= at {
            return (op.start == at).then_some(op);
        }
    }
}

fn load(code: &[u8], first: Op, mut rest: Instructions<'_>, loaded: u32) -> Option<Access> {
    let word = access(code, first, rest.clone())?;
    let needed = (1 << (word.base - 8)) | (1 << (word.register - 8));
    let displacement = rest.next()?.ok()?;
    let d = word.displacement;
    let bits = 33 - d.leading_zeros().max(d.leading_ones());
    if !word.load
        || loaded & needed != needed
        || first.end - first.start != 2
        || displacement.end - displacement.start != 1 + bits.div_ceil(7) as usize
        || !code[displacement.end..].starts_with(&[0x6a, 0x21, 1, 0x20, 0])
        || !code[..word.helper].ends_with(&[0x36, 2, 0xf0, 5, 0x10])
        || !code[word.helper + 5..].starts_with(LOAD_DOWNCOUNT)
        || !code[..word.end].ends_with(&[0x21, word.register as u8, 0x1a])
    {
        return None;
    }
    Some(word)
}
