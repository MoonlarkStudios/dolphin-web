// SPDX-License-Identifier: GPL-2.0-or-later
//! A self-edge can repeat inside the existing body. Cold entries keep
//! their original labels. Each iteration executes the original guest
//! effects, register flush, cycle charge and forward exits.

use crate::decode::{Op, instructions};
use crate::dispatch::Dispatch;
use crate::edits::ordered;
use crate::forward::{self, load_bytes};
use crate::lower::Summary;
use crate::paths::{self, Arm, Tail};
use crate::writer::Writer;

#[cfg(test)]
#[path = "repeat_tests.rs"]
mod tests;

/// Bypass dispatch and proven redundant GPR loads on static self-edges.
///
/// The caller contracts of [`crate::lower`] apply. Allow up to 18 extra
/// bytes per block in `output`. Discard it on refusal. Neither the
/// original body nor any offsets change unless a complete result fits.
pub fn lower_repeat(code: &[u8], offsets: &mut [u32], output: &mut [u8]) -> Option<Summary> {
    let head = Dispatch::parse(code)?;
    let blocks = paths::analyze(code, &head)?;
    let mut edits = [Edit::default(); 64];
    let mut count = 0;
    let mut length = code.len();
    for (index, block) in blocks[..head.len()].iter().enumerate() {
        let Some(tail) = block.tail else {
            continue;
        };
        let Some(edge) = Edge::choose(&head, index, tail) else {
            continue;
        };
        let mut edit = Edit {
            index,
            start: block.start,
            tail_start: tail.first.at,
            budget: tail.budget,
            latch: tail.resume + 4, // after returning = 0, before br $L
            ..Edit::default()
        };
        let mut encoded = Writer::new(&mut edit.backedge);
        edge.write(code, &mut encoded)?;
        edit.length = encoded.len();
        length += 2 + edit.length;
        edits[count] = edit;
        count += 1;
    }
    if count == 0 || !ordered(offsets) {
        return None;
    }
    let edits = &mut edits[..count];
    let registers = forward::analyze(code, &head)?;
    let mut out = Writer::new(output.get_mut(..length)?);
    let mut summary = Summary {
        repeats: count as u32,
        ..Summary::default()
    };
    let mut read = 0;
    for edit in &mut *edits {
        let block = registers[edit.index];
        if block.start != edit.start {
            return None;
        }
        out.push(code.get(read..edit.start)?)?;
        let skip = block.loaded & block.on_resume;
        summary.carried += skip.count_ones();
        out.extend(|space| block.prologue(code, skip, &[3, 0x40], space))?;
        edit.loaded_end = edit.start + load_bytes(block.loaded);
        out.push(code.get(edit.loaded_end..edit.latch)?)?;
        out.push(&edit.backedge[..edit.length])?;
        if summary.probe_offset == 0 {
            summary.probe_offset = out.len() - 3; // branch, depth zero, end
        }
        read = edit.latch;
        edit.shift_after = out.len() - read;
    }
    out.push(code.get(read..)?)?;
    summary.output_bytes = out.len();
    let result = out.finish();
    validate_and_retarget(code, offsets, head.body_start(), edits, result)?;
    // Reject any result over the decoder's nesting or fragment limits.
    if !instructions(result)?.all(|op| op.is_ok()) {
        return None;
    }
    move_sites(offsets, edits);
    Some(summary)
}

#[derive(Default, Clone, Copy)]
struct Edit {
    index: usize,
    start: usize,
    loaded_end: usize,
    tail_start: usize,
    budget: usize,
    latch: usize,
    shift_after: usize,
    backedge: [u8; 16],
    length: usize,
}

struct Edge {
    // Copy this arm's original i32.const when the target is ambiguous.
    check_pc: Option<usize>,
    check_fp: bool,
}

impl Edge {
    fn choose(head: &Dispatch, index: usize, tail: Tail) -> Option<Self> {
        let pc = head.entries()[index];
        let (own, alternate) = if tail.first.pc == pc {
            (tail.first, tail.second)
        } else {
            (tail.second.filter(|arm| arm.pc == pc)?, Some(tail.first))
        };
        // An unguarded forward test has already consumed that outcome.
        // In particular, a gated forward target can still reach the latch.
        let remains = |arm: Arm| {
            arm.pc != pc
                && head
                    .index(arm.pc)
                    .is_none_or(|j| (tail.direct & !tail.gated) & (1u64 << j) == 0)
        };
        Some(Self {
            check_pc: alternate.is_some_and(remains).then_some(own.at + 2),
            check_fp: head.requires_fp(index),
        })
    }

    fn write(self, code: &[u8], out: &mut Writer<'_>) -> Option<()> {
        if let Some(at) = self.check_pc {
            // The tail recognizer already decoded this canonical constant.
            let mut end = at + 1;
            while *code.get(end)? >= 128 {
                end += 1;
            }
            out.push(&[0x20, 56])?;
            out.push(code.get(at..=end)?)?;
            out.push(&[0x46])?;
        }
        if self.check_fp {
            out.push(&[0x20, 64, 0x45])?;
            if self.check_pc.is_some() {
                out.push(&[0x71])?;
            }
        }
        let guarded = self.check_pc.is_some() || self.check_fp;
        out.push(&[if guarded { 0x0d } else { 0x0c }, 0, 0x0b])
    }
}

// The recognized prefix cannot branch out of its own nested constructs.
// Only the budget and explicit forward tests cross the extra loop label.
// The old br $L follows the new end, so its depth stays unchanged.
fn validate_and_retarget(
    code: &[u8],
    offsets: &[u32],
    body_start: usize,
    mut edits: &[Edit],
    out: &mut [u8],
) -> Option<()> {
    let mut sites = offsets.iter().copied().peekable();
    let mut shift = 0;
    for item in instructions(code)? {
        let op = item.ok()?;
        while let Some((edit, rest)) = edits.split_first() {
            if op.start < edit.latch {
                break;
            }
            shift = edit.shift_after;
            edits = rest;
        }
        let active = edits.first().filter(|edit| op.start >= edit.start);
        while let Some(site) = sites.next_if(|&at| (at as usize) < op.end) {
            if !relocatable(op, site as usize)
                || (op.start < body_start && op.opcode != 4)
                || active.is_some_and(|edit| {
                    op.start < edit.loaded_end || (op.start >= edit.tail_start && op.opcode != 0x0d)
                })
            {
                return None;
            }
        }
        if op.opcode == 0x0d && active.is_some_and(|edit| op.start >= edit.budget) {
            let at = op.start + shift + 2 + 1;
            let label = out.get_mut(at)?;
            if *label >= 127 {
                return None;
            }
            *label += 1;
        }
    }
    (sites.next().is_none() && edits.is_empty()).then_some(())
}

// Relocations in reordered loads are forbidden. All other sites move
// monotonically by the loop opening and the inserted backedge.
fn move_sites(offsets: &mut [u32], mut edits: &[Edit]) {
    let mut shift = 0;
    for site in offsets {
        let at = *site as usize;
        while let Some((edit, rest)) = edits.split_first() {
            if at < edit.latch {
                break;
            }
            shift = edit.shift_after;
            edits = rest;
        }
        let inside = edits.first().is_some_and(|edit| at >= edit.start);
        *site += (shift + 2 * usize::from(inside)) as u32;
    }
}

fn relocatable(op: Op, at: usize) -> bool {
    match op.opcode {
        0x04 | 0x0d => at == op.start,
        0x10 | 0x12 | 0x41 => at == op.start + 1 && at + 5 == op.end,
        0x28..=0x3e => at >= op.start + 2 && at + 5 == op.end,
        _ => false,
    }
}
