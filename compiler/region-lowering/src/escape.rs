// SPDX-License-Identifier: GPL-2.0-or-later
//! Bypass a sparse PC search when a register transfer cannot hit any
//! entry. The existing miss path still owns chaining and nested returns.

use crate::Summary;
use crate::decode::instructions;
use crate::dispatch::Dispatch;
use crate::labels::relocatable;
use crate::writer::{MAX_SITES, Writer};
use crate::{exits, paths};

#[cfg(test)]
#[path = "escape_tests.rs"]
mod tests;

/// Test the unsigned PC range before redispatching a register branch.
///
/// Supply a complete original fragment and sorted sites as in [`crate::lower`].
/// Allow up to 18 additional bytes per block. On refusal discard the output.
/// Input code and offsets remain unchanged on every refusal.
pub fn lower_escape(code: &[u8], offsets: &mut [u32], output: &mut [u8]) -> Option<Summary> {
    if offsets.len() > MAX_SITES || !offsets.is_sorted() {
        return None;
    }
    let head = Dispatch::parse(code)?;
    let min = *head.entries().iter().min()?;
    let span = *head.entries().iter().max()? - min;
    if head.len() < 6 || span / 4 < 4 * head.len() as u32 {
        return None; // a short ladder or a dense br_table
    }
    let blocks = paths::analyze(code, &head)?;
    let blocks = &blocks[..head.len()];
    let classes = exits::classify(code, &head, blocks)?;

    // Dispatch proved every FP-gated entry is in the main map. Below
    // min, PC - min wraps above max - min. Above max it also exceeds
    // that difference. Holes and both endpoints retain the entire head.
    let mut storage = [0; 16];
    let mut predicate = Writer::new(&mut storage);
    predicate.push(&[0x20, 56])?;
    predicate.i32_const(min as i32)?;
    predicate.push(&[0x6b])?; // i32.sub
    predicate.i32_const(span as i32)?;
    predicate.push(&[0x4b])?; // i32.gt_u
    let predicate = predicate.finish();

    let mut out = Writer::new(output);
    let mut insertions = [0; 64];
    let mut count = 0;
    let mut copied = 0;
    for (index, block) in blocks.iter().enumerate() {
        if !matches!(classes[index], 5..=7) {
            continue;
        }
        // The classifier selects the register tails. Check their terminal
        // set 63 and br $L again. Neither the flag nor PC changes here.
        let depth = (head.len() - index) as u8;
        let start = block.end.checked_sub(4)?;
        if start < block.start || code.get(start..block.end)? != [0x21, 63, 0x0c, depth] {
            return None;
        }
        let at = start + 2;
        out.push(code.get(copied..at)?)?;
        out.push(predicate)?;
        out.push(&[0x0d, depth - 1])?; // br_if $D
        insertions[count] = at;
        count += 1;
        copied = at; // retain br $L
    }
    if count == 0 {
        return None;
    }
    out.push(code.get(copied..)?)?;
    let result = out.finish();
    let edits = &insertions[..count];
    verify(code, head.body_start(), offsets, edits)?;
    if !instructions(result)?.all(|op| op.is_ok()) {
        return None;
    }
    // Every site is inside the bounded input and shifts by at most
    // 64 * 18 bytes. Commit only after all fallible checks have passed.
    let width = predicate.len() + 2;
    let mut passed = 0;
    for site in offsets {
        while passed < count && edits[passed] <= *site as usize {
            passed += 1;
        }
        *site += (passed * width) as u32;
    }
    Some(Summary {
        escapes: count as u32,
        output_bytes: result.len(),
        probe_offset: edits[0] + predicate.len(),
        ..Summary::default()
    })
}

// Demand a decoded branch at each insertion and immutable head constants.
// The pinned head has only XER and FP hints, both on if instructions.
fn verify(code: &[u8], body: usize, offsets: &[u32], mut edits: &[usize]) -> Option<()> {
    let mut sites = offsets.iter().copied().peekable();
    for item in instructions(code)? {
        let op = item.ok()?;
        if let Some((&at, rest)) = edits.split_first()
            && at < op.end
        {
            if op.start != at || op.opcode != 0x0c {
                return None;
            }
            edits = rest;
        }
        while let Some(site) = sites.next_if(|&site| (site as usize) < op.end) {
            if !relocatable(op, site as usize) || (op.start < body && op.opcode != 4) {
                return None;
            }
        }
    }
    (edits.is_empty() && sites.next().is_none()).then_some(())
}
