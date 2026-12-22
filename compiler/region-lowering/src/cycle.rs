// SPDX-License-Identifier: GPL-2.0-or-later
//! Keep a pair of mutually reachable blocks in a local loop. The existing
//! dispatch labels stay live, including one optional intervening body.
//! Only the backedge skips the dispatcher. No guest operation moves.

use crate::decode::instructions;
use crate::dispatch::Dispatch;
use crate::labels::relocatable;
use crate::lower::Summary;
use crate::paths::{self, Block};
use crate::writer::Writer;

#[cfg(test)]
#[path = "cycle_tests.rs"]
mod tests;

// Dispatch::parse checks the nine local groups. The final group of
// two or three i32s starts at local 63.
const FRAME_COUNT: usize = 17;

#[derive(Clone, Copy, Default)]
struct Edit {
    start: usize,
    last: usize,
    latch: usize,
    inside: usize,
    after: usize,
}

/// Lower disjoint two-block cycles in an original C++ fragment.
///
/// The caller contracts of [`crate::lower`] apply. Reserve up to 18 bytes
/// per body and discard the scratch output on refusal. Relocations only
/// change after the entire transformed expression passes validation.
pub fn lower_cycle(code: &[u8], offsets: &mut [u32], output: &mut [u8]) -> Option<Summary> {
    let head = Dispatch::parse(code)?;
    let blocks = paths::analyze(code, &head)?;
    let tag = 63 + code[FRAME_COUNT];
    let mut edits = [Edit::default(); 32];
    let mut count = 0;
    let mut summary = Summary::default();
    let mut out = Writer::new(output);
    let mut read = 0;
    let mut first = 0;
    while first + 1 < head.len() {
        let Some(last) = latch_index(&head, &blocks, first) else {
            first += 1;
            continue;
        };
        let start = blocks[first].start;
        // Keep the complete charge, budget exit, forward checks and
        // returning = 0. On a miss, resume at the original br $L.
        let latch = blocks[last].tail?.resume + 4;
        out.push(code.get(read..start)?)?;
        open(&mut out, tag, last == first + 2)?;
        let inside = out.len() - start;
        out.push(code.get(start..latch)?)?;
        out.push(&[0x20, 56])?;
        out.i32_const(head.entries()[first] as i32)?;
        out.push(&[0x46])?;
        if head.requires_fp(first) {
            out.push(&[0x20, 64, 0x45, 0x71])?;
        }
        // The predicate doubles as the next selector. A failed test
        // leaves zero for the next external entry, whatever its label.
        out.push(&[0x22, tag, 0x0d, 0, 0x0b])?;
        if count == 0 {
            summary.probe_offset = out.len() - 3;
        }
        edits[count] = Edit {
            start,
            last,
            latch,
            inside,
            after: out.len() - latch,
        };
        count += 1;
        read = latch;
        first = last + 1;
    }
    if count == 0 || !offsets.is_sorted() {
        return None;
    }
    out.push(code.get(read..)?)?;
    let result = out.finish();
    result[FRAME_COUNT] += 1;
    let edits = &edits[..count];
    retarget(code, result, offsets, &blocks[..head.len()], edits)?;
    if !instructions(result)?.all(|op| op.is_ok()) {
        return None;
    }
    let mut pending = edits;
    let mut shift = 0;
    for site in offsets {
        let at = *site as usize;
        while let Some((edit, rest)) = pending.split_first() {
            if at < edit.latch {
                break;
            }
            shift = edit.after;
            pending = rest;
        }
        if let Some(edit) = pending.first().filter(|edit| at >= edit.start) {
            shift = edit.inside;
        }
        *site += shift as u32;
    }
    summary.cycles = count as u32;
    summary.output_bytes = result.len();
    Some(summary)
}

fn latch_index(head: &Dispatch, blocks: &[Block], first: usize) -> Option<usize> {
    let forward = blocks[first].tail?.direct;
    let pc = head.entries()[first];
    (first + 1..head.len().min(first + 3)).find(|&last| {
        forward & (1u64 << last) != 0
            && blocks[last].tail.is_some_and(|tail| {
                tail.first.pc == pc || tail.second.is_some_and(|arm| arm.pc == pc)
            })
    })
}

// Close the old labels, enter the loop and recreate the interior labels.
// A private local starts at zero and is cleared before ANY guest code.
// The original label selects the body even if the incoming PC is stale.
fn open(out: &mut Writer<'_>, tag: u8, middle: bool) -> Option<()> {
    if middle {
        // Enter via A (-1 + 2), M (0 + 2) or B (0). Repeat via A (1).
        out.push(&[0x41, 0x7f, 0x21, tag, 0x0b])?;
        out.push(&[0x20, tag, 0x41, 2, 0x6a, 0x21, tag, 0x0b])?;
        out.push(&[3, 0x40, 2, 0x40, 2, 0x40, 2, 0x40])?;
        out.push(&[0x20, tag, 0x41, 0, 0x21, tag])?;
        out.push(&[0x0e, 2, 2, 0, 1, 0x0b])
    } else {
        // Enter via A (1) or B (0). Repeat via A (1).
        out.push(&[0x41, 1, 0x21, tag, 0x0b, 3, 0x40, 2, 0x40])?;
        out.push(&[0x20, tag, 0x41, 0, 0x21, tag, 0x45, 0x0d, 0])
    }
}

// A branch crosses the new loop only when it exits all nested constructs
// AND the remaining interior labels. This also handles an opaque middle
// body with early exits to the original dispatcher.
fn retarget(
    code: &[u8],
    out: &mut [u8],
    offsets: &[u32],
    blocks: &[Block],
    mut edits: &[Edit],
) -> Option<()> {
    let mut sites = offsets.iter().copied().peekable();
    let mut index = 0;
    let mut depth = 0usize;
    for item in instructions(code)? {
        let op = item.ok()?;
        while edits.first().is_some_and(|edit| op.start >= edit.latch) {
            if depth != 0 {
                return None;
            }
            edits = &edits[1..];
        }
        while index < blocks.len() && op.start >= blocks[index].end {
            index += 1;
        }
        let active = edits.first().filter(|edit| op.start >= edit.start);
        while let Some(site) = sites.next_if(|&at| (at as usize) < op.end) {
            if !relocatable(op, site as usize)
                || (op.start < blocks[0].start && op.opcode != 4)
                || (active.is_some()
                    && op.opcode != 0x0d
                    && blocks
                        .get(index)?
                        .tail
                        .is_some_and(|tail| op.start >= tail.first.at))
            {
                return None;
            }
        }
        let Some(edit) = active else { continue };
        if op.start < blocks.get(index)?.start {
            // The original end separating two bodies.
            if depth != 0 || op.opcode != 0x0b {
                return None;
            }
            continue;
        }
        match op.opcode {
            2..=4 => depth += 1,
            0x0b => depth = depth.checked_sub(1)?,
            0x0c | 0x0d => {
                let label = out.get_mut(op.start + edit.inside + 1)?;
                if op.end != op.start + 2 || *label >= 127 {
                    return None;
                }
                if usize::from(*label) >= depth + edit.last.checked_sub(index)? {
                    *label += 1;
                }
            }
            0x0e => return None,
            _ => {}
        }
    }
    (sites.next().is_none() && edits.is_empty()).then_some(())
}
